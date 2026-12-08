#!/usr/bin/env node
// purserd: Purser for a server where Orca cannot run plugins or has no OS key store, such as a
// client's headless VPS. It answers the same `purser` command over the same socket as the Orca
// plugin does on a desktop, and keeps the secrets in an encrypted file (vault.mjs).
//
// The person answers from the Purser panel of Orca on their own computer, which connects here
// over the private network (remote.mjs). With nobody connected, a missing secret is stored from
// their computer with `ssh -t <host> purser set NAME`. Either way the value never passes through
// an agent or the chat.
import { randomUUID } from 'node:crypto'
import { connect, createServer } from 'node:net'
import { chmod, mkdir, unlink } from 'node:fs/promises'
import { homedir, hostname } from 'node:os'
import { dirname, join } from 'node:path'
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { cleanValue, nameProblem, normalizeName } from '../cli/names.mjs'
import { projectOf } from '../cli/project.mjs'
import { connectionCode, serveRemote, tailscaleTrust, tokenFor } from './remote.mjs'
import { Vault } from './vault.mjs'

const MAX_REQUEST_BYTES = 256 * 1024
/** Open asks kept at once; the oldest go first. */
const MAX_ASKS = 50

const stateDir = (env) => join(env.PURSER_HOME_DIR || homedir(), '.purser')
const socketPath = (env) => env.PURSER_SOCK || join(stateDir(env), 'purser.sock')

/** A project as a caller sent it: an absolute folder and a short name. */
export function checkedProject(raw) {
  if (!raw || typeof raw !== 'object') return null
  const { key, name } = raw
  if (typeof key !== 'string' || !key.startsWith('/') || key.length > 4096 || /[\0-\x1f\x7f]/.test(key)) return null
  return { key, name: typeof name === 'string' && name ? name.slice(0, 120) : key.split('/').pop() || key }
}

const shellQuote = (text) => (/^[A-Za-z0-9_./:@%+=-]+$/.test(text) ? text : `'${text.replace(/'/g, `'\\''`)}'`)

export function checkedName(raw) {
  const name = normalizeName(raw)
  const problem = nameProblem(name)
  if (problem) throw new Error(problem)
  return name
}

/**
 * The project as this machine names it, or null when `project.key` is not a repository here.
 * The name shown to the person comes from the folder, never from what the caller sent.
 */
const realProject = (project) => {
  const found = projectOf(project.key)
  return found?.key === project.key ? found : null
}

/** After the last panel hangs up, waits end this much later: a reconnect is not a goodbye. */
const NO_PANEL_GRACE_MS = 5_000

/**
 * Everything purserd does, apart from how callers reach it: the local socket (`handle`) and the
 * panel on the person's computer (`snapshot`, `subscribe`, `store`, `unstore`, `decline`).
 */
export function createCore(vault, { host, log = () => undefined, resolveProject = realProject, graceMs = NO_PANEL_GRACE_MS }) {
  const asks = new Map()
  /** Panels connected right now: while there is one, `need` waits for its answer. */
  const listeners = new Set()
  let lonely

  /** A project a caller names, checked against this machine. */
  function localProject(raw) {
    const project = checkedProject(raw)
    if (raw && !project) throw new Error('not a project path')
    if (!project) return null
    const found = resolveProject(project)
    if (!found) throw new Error(`${project.key} is not a Git repository on this server`)
    return found
  }

  function setCommand(name, project) {
    // A command over ssh gets no login PATH, so name the launcher by its place in the home.
    const remote = `.local/bin/purser set ${name}${project ? ` --project ${shellQuote(project.key)}` : ''}`
    // ssh joins its arguments into one line for the remote shell: quote once more for it.
    return `ssh -t ${shellQuote(host)} ${project ? shellQuote(remote) : remote}`
  }

  function hint(name, project) {
    return (
      `purser: ${name} is not stored on this server and no Purser panel is connected. Ask the person to store it ` +
      `from their own computer, never in the chat: ${setCommand(name, null)}` +
      (project ? ` (for every project here), or ${setCommand(name, project)} (for ${project.name} only).` : '.') +
      ' Then run the same purser need command again.'
    )
  }

  function snapshot() {
    return {
      host,
      secrets: vault.all(),
      asks: [...asks.values()].map(({ settle: _settle, ...ask }) => ask).sort((a, b) => a.at - b.at)
    }
  }

  function changed() {
    const next = snapshot()
    for (const listener of listeners) {
      try {
        listener(next)
      } catch (error) {
        log(`a panel could not be told: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }

  /** Ends every wait without an answer: the agent hears it is still pending, with the ssh command. */
  function releaseWaits() {
    for (const ask of asks.values()) for (const done of ask.settle) done('gone')
  }

  function settle(id, outcome) {
    const ask = asks.get(id)
    if (!ask) return
    asks.delete(id)
    for (const done of ask.settle) done(outcome)
  }

  function settleAnswered() {
    for (const ask of [...asks.values()]) if (vault.resolve(ask.name, ask.project)) settle(ask.id, 'provided')
  }

  async function store(rawName, rawProject, rawValue) {
    const name = checkedName(rawName)
    const project = localProject(rawProject)
    const value = cleanValue(typeof rawValue === 'string' ? rawValue : '')
    if (!value) throw new Error('empty value: nothing stored')
    await vault.set(name, project, value)
    settleAnswered()
    log(`stored ${name}${project ? ` for ${project.name}` : ' for every project'}`)
    changed()
    return { stored: name, project: project?.name ?? null }
  }

  async function unstore(rawName, rawProject) {
    const name = checkedName(rawName)
    const project = checkedProject(rawProject)
    const removed = await vault.remove(name, project)
    if (removed) {
      log(`removed ${name}${project ? ` from ${project.name}` : ''}`)
      changed()
    }
    return { removed }
  }

  function decline(id) {
    if (!asks.has(id)) return false
    settle(id, 'declined')
    changed()
    return true
  }

  async function handle(request, { signal } = {}) {
    const project = checkedProject(request.project)
    switch (request.op) {
      case 'list':
        return {
          server: 'purserd',
          project,
          secrets: vault.visible(project).map(({ name, short, project: owner }) => ({ name, short, project: owner?.name ?? null })),
          waiting: [...asks.values()].filter((ask) => !ask.project || ask.project.key === project?.key).map((ask) => ask.name)
        }
      case 'env': {
        const wanted = Array.isArray(request.names) ? request.names.filter((name) => typeof name === 'string') : undefined
        return vault.valuesFor(project, wanted)
      }
      case 'need': {
        const name = checkedName(request.name)
        // The panel shows this project to the person: one that exists here, by its real name.
        const project = request.project ? localProject(request.project) : null
        if (vault.resolve(name, project)) return { status: 'available' }
        let ask = [...asks.values()].find((entry) => entry.name === name && entry.project?.key === project?.key)
        if (!ask) {
          const reason = typeof request.reason === 'string' ? request.reason.slice(0, 300) : ''
          const from = typeof request.from === 'string' && request.from ? request.from.slice(0, 80) : 'An agent'
          ask = { id: randomUUID(), name, project, reason, from, at: Date.now(), settle: new Set() }
          asks.set(ask.id, ask)
          if (asks.size > MAX_ASKS) settle(asks.keys().next().value, 'gone')
          log(`${from} asked for ${name}${project ? ` in ${project.name}` : ''}`)
          changed()
        }
        if (!listeners.size) return { status: 'pending', hint: hint(name, project) }
        // A panel is connected: wait for its answer, as the desktop plugin does. If the command
        // line gives up first, the ask stays open in the panel.
        const waitingOn = ask
        const outcome = await new Promise((resolve) => {
          const done = (result) => resolve(result)
          waitingOn.settle.add(done)
          signal?.addEventListener('abort', () => {
            waitingOn.settle.delete(done)
            resolve('gone')
          })
        })
        return outcome === 'gone' ? { status: 'pending', hint: hint(name, project) } : { status: outcome }
      }
      case 'set':
        return store(request.name, request.project, request.value)
      case 'unset':
        return unstore(request.name, request.project)
      default:
        throw new Error(`unknown request "${request.op}"`)
    }
  }

  return {
    handle,
    snapshot,
    store,
    unstore,
    decline,
    /** Calls `listener` with a fresh snapshot after every change, until the returned function runs. */
    subscribe(listener) {
      listeners.add(listener)
      clearTimeout(lonely)
      return () => {
        listeners.delete(listener)
        if (listeners.size) return
        clearTimeout(lonely)
        lonely = setTimeout(() => {
          if (!listeners.size) releaseWaits()
        }, graceMs)
        lonely.unref?.()
      }
    },
    /** Ends every wait, for a stop: the agents hear "pending", never "declined". */
    close() {
      clearTimeout(lonely)
      releaseWaits()
      asks.clear()
    }
  }
}

function answers(path) {
  return new Promise((resolve) => {
    const probe = connect(path)
    probe.once('connect', () => {
      probe.destroy()
      resolve(true)
    })
    probe.once('error', () => resolve(false))
  })
}

/**
 * Listens on `path`: one JSON line in, one JSON line out. Only this user can open the folder.
 * `handle` gets a signal that aborts when the caller hangs up, so a long wait can stop.
 */
export async function serve(path, handle, log) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  await chmod(dirname(path), 0o700)
  // A restart closes the old socket a moment after the new process starts: give it time.
  for (let attempt = 0; await answers(path); attempt += 1) {
    if (attempt === 3) throw new Error(`another Purser already answers on ${path}`)
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  await unlink(path).catch(() => undefined)
  const open = new Set()
  const server = createServer((socket) => {
    open.add(socket)
    const hungUp = new AbortController()
    socket.on('close', () => {
      open.delete(socket)
      hungUp.abort()
    })
    let buffer = ''
    let answered = false
    const reply = (body) => {
      if (!socket.destroyed) socket.end(`${JSON.stringify(body)}\n`)
    }
    socket.setEncoding('utf8')
    socket.on('error', () => hungUp.abort())
    socket.on('data', (chunk) => {
      if (answered) return
      buffer += chunk
      if (buffer.length > MAX_REQUEST_BYTES) {
        answered = true
        reply({ ok: false, error: 'request too large' })
        return
      }
      const end = buffer.indexOf('\n')
      if (end === -1) return
      answered = true
      let request
      try {
        request = JSON.parse(buffer.slice(0, end))
        if (!request || typeof request.op !== 'string') throw new Error('no op')
      } catch {
        reply({ ok: false, error: 'bad request' })
        return
      }
      handle(request, { signal: hungUp.signal }).then(
        (body) => reply({ ok: true, ...body }),
        (error) => reply({ ok: false, error: error instanceof Error ? error.message : String(error) })
      )
    })
  })
  server.on('error', (error) => log(`socket error: ${error.message}`))
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(path, () => {
      server.off('error', reject)
      resolve()
    })
  })
  await chmod(path, 0o600)
  return {
    /** Stops listening and hangs up on callers still connected, so a stop never waits on them. */
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve())
        for (const socket of open) socket.destroy()
      })
  }
}

/**
 * Starts purserd. With PURSER_LISTEN (`<private-ip>:<port>`), it also serves the Purser panel on
 * that address, with the token in ~/.purser/remote.token; `purser pair` prints the code to paste.
 */
export async function start(env = process.env, log = (message) => console.error(`purserd: ${message}`)) {
  const dir = stateDir(env)
  const vault = new Vault(dir)
  await vault.load()
  const graceMs = Number(env.PURSER_PANEL_GRACE_MS) >= 0 && env.PURSER_PANEL_GRACE_MS ? Number(env.PURSER_PANEL_GRACE_MS) : undefined
  const core = createCore(vault, { host: env.PURSER_SSH_HOST || hostname(), log, graceMs })
  let remote = null
  let code = null
  let trusted = null
  if (env.PURSER_LISTEN && env.PURSER_TRUST_LOGIN) {
    // Tailscale identity: nothing to pair, the panel finds this server through Orca.
    trusted = env.PURSER_TRUST_LOGIN
    const trust = tailscaleTrust({ login: trusted, bin: env.PURSER_TAILSCALE || 'tailscale', log })
    remote = await serveRemote(core, { listen: env.PURSER_LISTEN, trust, log })
  } else if (env.PURSER_LISTEN) {
    const token = await tokenFor(dir)
    remote = await serveRemote(core, { listen: env.PURSER_LISTEN, token, log })
    code = connectionCode(env.PURSER_LISTEN, token)
  }
  const path = socketPath(env)
  const handle = async (request, context) => (request.op === 'pair' ? { code, trusted } : core.handle(request, context))
  const server = await serve(path, handle, log)
  log(`serving on ${path}`)
  return {
    vault,
    core,
    remote,
    async stop() {
      // Hang up first: an agent waiting in need hears the restart, not an answer.
      await server.close()
      await remote?.close()
      core.close()
      await unlink(path).catch(() => undefined)
      await vault.settled()
    }
  }
}

const invoked = process.argv[1] ? realpathSync(process.argv[1]) : ''
if (invoked === fileURLToPath(import.meta.url)) {
  start().then(
    (running) => {
      const quit = () => void running.stop().finally(() => process.exit(0))
      process.on('SIGTERM', quit)
      process.on('SIGINT', quit)
    },
    (error) => {
      console.error(`purserd: ${error.message}`)
      process.exit(1)
    }
  )
}
