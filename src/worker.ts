// The plugin's worker: keeps the secrets, answers the panel and the `purser` command, and
// hooks agent launches and tool calls. Orca transpiles this file when it loads: no build step.
import { randomUUID } from 'node:crypto'
import type { Server } from 'node:net'
import type { OrcaWorkerApi } from 'orca/worker'
import { withInstructions } from './launch'
import { pairedServers, probe, PURSER_PORT } from './discover'
import { findOrca, panelOpener, runner } from './open-panel'
import { cleanValue, nameProblem, normalizeName, referencesName } from './names'
import type { AskRow, Project, PurserState, RemoteServer } from './protocol'
import { parseConnectionCode, RemoteLink, type RemoteConfig } from './remote'
import { serve, stop, type Request } from './server'
import { home, installSetup, launcherPath, refreshLauncher, removeSetup, setupState, socketPath } from './setup'
import { Store } from './store'
import { projectOf } from '../cli/project.mjs'

type Ask = AskRow & { settle: Set<(outcome: 'provided' | 'declined') => void> }

/** Tool names agents give their shell tool. Only Claude Code waits for the hook's answer. */
const SHELL_TOOLS = new Set(['Bash', 'bash', 'shell', 'exec_command', 'local_shell'])

let shutdown: (() => Promise<void>) | null = null

const REMOTES = 'remotes'
/** How often Orca's paired servers are checked for purserd, besides at start. */
const DISCOVER_EVERY_MS = 5 * 60_000
const remoteTokenKey = (id: string): string => `remote:${id}`

function invalid(message: string): Error {
  return Object.assign(new Error(message), { code: 'invalid_params' })
}

/** A project as a caller sent it, checked: an absolute folder and a short name. */
function checkedProject(raw: unknown): Project | null {
  if (!raw || typeof raw !== 'object') return null
  const { key, name } = raw as Record<string, unknown>
  if (typeof key !== 'string' || !key.startsWith('/') || key.length > 4096) return null
  return { key, name: typeof name === 'string' && name ? name.slice(0, 120) : key.split('/').pop() || key }
}

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  const store = new Store(orca)
  const asks = new Map<string, Ask>()
  const socket = socketPath()
  let server: Server | null = null
  let protection: PurserState['protection'] = 'os-keyring'
  let currentProject: Project | null = null
  const openPanel = panelOpener((message) => orca.log(message))
  const links = new Map<string, RemoteLink>()
  /** Asks from servers already announced, so a reconnect does not notify again. */
  const announced = new Set<string>()

  function remoteRows(): RemoteServer[] {
    return [...links.values()].map((link) => ({
      ...link.config,
      discovered: link.config.discovered === true,
      status: link.status,
      problem: link.problem,
      secrets: link.snapshot?.secrets ?? [],
      asks: link.snapshot?.asks ?? []
    }))
  }

  async function state(): Promise<PurserState> {
    await store.ready()
    return {
      protection,
      secrets: store.rows(),
      asks: [...asks.values()].map(({ settle: _settle, ...row }) => row).sort((a, b) => a.at - b.at),
      currentProject,
      serving: server !== null,
      remotes: remoteRows()
    }
  }

  /** Tells every open panel and the status bar what changed, and answers the caller. */
  async function changed(): Promise<PurserState> {
    const next = await state()
    orca.panels.post('state.changed', next)
    const names = [...next.asks.map((ask) => ask.name), ...next.remotes.flatMap((remote) => remote.asks.map((ask) => `${ask.name} (${remote.name})`))]
    const waiting = names.length
    void orca.host
      .call('statusBar.update', {
        id: 'purser',
        text: waiting ? `Purser: ${waiting} waiting` : 'Purser',
        tone: waiting ? 'warning' : 'neutral',
        tooltip: waiting
          ? `An agent is waiting for ${names.join(', ')}. Open the Purser panel.`
          : `Purser: ${next.secrets.length} ${next.secrets.length === 1 ? 'secret' : 'secrets'} stored`
      })
      .catch(() => undefined)
    return next
  }

  function settle(id: string, outcome: 'provided' | 'declined'): void {
    const ask = asks.get(id)
    if (!ask) return
    asks.delete(id)
    for (const done of ask.settle) done(outcome)
  }

  /** Every ask that a stored secret now answers, in the project it was asked from. */
  function settleAnswered(): void {
    for (const ask of [...asks.values()]) {
      if (store.resolve(ask.name, ask.project)) settle(ask.id, 'provided')
    }
  }

  function checkedName(raw: unknown): string {
    const name = normalizeName(typeof raw === 'string' ? raw : '')
    const problem = nameProblem(name)
    if (problem) throw invalid(problem)
    return name
  }

  // --- The panel -------------------------------------------------------------------------

  orca.panels.handle('state.get', () => state())

  orca.panels.handle('secret.save', async ({ name: rawName, value: rawValue, project }) => {
    const name = checkedName(rawName)
    const value = cleanValue(typeof rawValue === 'string' ? rawValue : '')
    if (!value) throw invalid('Paste the value to store.')
    if (protection === 'unavailable') throw invalid('This machine has no key store to protect secrets with.')
    await store.save(name, checkedProject(project), value)
    settleAnswered()
    return changed()
  })

  orca.panels.handle('secret.update', async ({ id, value: rawValue, project }) => {
    const value = rawValue === undefined ? undefined : cleanValue(String(rawValue))
    if (value === '') throw invalid('Paste the new value, or leave the field empty to keep the current one.')
    await store.update(String(id), {
      value,
      project: project === undefined ? undefined : checkedProject(project)
    }).catch((error: unknown) => {
      throw invalid(error instanceof Error ? error.message : String(error))
    })
    settleAnswered()
    return changed()
  })

  orca.panels.handle('secret.delete', async ({ id }) => {
    await store.delete(String(id))
    return changed()
  })

  orca.panels.handle('ask.decline', async ({ id }) => {
    settle(String(id), 'declined')
    return changed()
  })

  orca.commands.register('purser.setupOutside', async () => {
    await installSetup()
    const items = await setupState()
    return `Installed: ${items.map((item) => item.path.replace(home(), '~')).join(', ')}. Agents you start outside Orca can now use purser.`
  })

  orca.commands.register('purser.removeOutside', async () => {
    await removeSetup()
    return 'Removed the purser command and skill installed for agents outside Orca. Agents Orca starts keep working.'
  })

  orca.commands.register('purser.status', async () => {
    const { secrets, asks: local, remotes } = await state()
    const waiting = [...local, ...remotes.flatMap((remote) => remote.asks.map((ask) => ({ ...ask, name: `${ask.name} (${remote.name})` })))]
    const stored = secrets.length
      ? `Stored: ${secrets.map((secret) => secret.name).join(', ')}.`
      : 'Nothing stored yet. Open the Purser panel in the right sidebar to add a secret.'
    return waiting.length
      ? `${stored} Waiting for you in the Purser panel: ${waiting.map((ask) => ask.name).join(', ')}.`
      : stored
  })

  // --- Servers running purserd ------------------------------------------------------------

  function linkFor(id: unknown): RemoteLink {
    const link = links.get(String(id))
    if (!link) throw invalid('That server is no longer paired.')
    return link
  }

  /** New asks from a server get the same notice and panel as local ones. */
  function onRemoteChange(link: RemoteLink): void {
    if (!links.has(link.config.id)) return
    const open = new Set((link.snapshot?.asks ?? []).map((ask) => `${link.config.id}:${ask.id}`))
    // Answered or gone asks are forgotten, so the set only holds what is open now.
    if (link.status === 'connected') {
      for (const key of announced) if (key.startsWith(`${link.config.id}:`) && !open.has(key)) announced.delete(key)
    }
    for (const ask of link.snapshot?.asks ?? []) {
      const key = `${link.config.id}:${ask.id}`
      if (announced.has(key)) continue
      announced.add(key)
      void orca.host
        .call('notifications.show', {
          title: `${ask.from} on ${link.config.name} needs ${ask.name}`,
          body: ask.reason ? `${ask.reason} Paste it in the Purser panel.` : 'Paste it in the Purser panel.'
        })
        .catch(() => undefined)
      void openPanel()
    }
    void changed().catch(() => undefined)
  }

  function startLink(config: RemoteConfig, token: string | null): void {
    links.get(config.id)?.stop()
    const link = new RemoteLink(config, token, onRemoteChange)
    links.set(config.id, link)
    link.start()
  }

  async function saveRemotes(): Promise<void> {
    // Found ones are found again at every start; only servers paired with a code are kept.
    await orca.storage.set(REMOTES, [...links.values()].filter((link) => !link.config.discovered).map((link) => link.config))
  }

  /**
   * Servers paired in Orca that run purserd, shown without pairing anything here. One that is
   * no longer paired in Orca disappears. A server already paired with a code is left alone.
   */
  let discovering: Promise<void> | null = null
  /** Set by deactivate: a search still running must not start links after it. */
  let stopped = false
  function discover(): Promise<void> {
    discovering ??= (async () => {
      const cli = await findOrca()
      if (!cli) {
        orca.log(`no orca command found next to ${process.execPath} or on PATH; servers paired in Orca are not looked for`)
        return
      }
      // Loopback only in tests: on a real machine those endpoints are SSH tunnels elsewhere.
      const servers = await pairedServers(runner(cli), { allowLoopback: process.env.PURSER_DISCOVER_LOOPBACK === '1' })
      // Orca did not answer this time: keep what is connected rather than drop it.
      if (!servers) orca.log(`${cli} environment list did not answer; keeping the servers already found`)
      if (!servers || stopped) return
      const port = Number(process.env.PURSER_REMOTE_PORT) || PURSER_PORT
      const seen = new Set<string>()
      for (const server of servers) {
        const id = `env:${server.envId}`
        seen.add(id)
        const known = links.get(id)
        if (known) {
          known.config.name = server.name
          continue
        }
        const url = `http://${server.ip}:${port}`
        if ([...links.values()].some((link) => link.config.url === url)) continue
        const found = await probe(url)
        orca.log(`${server.name} (${url}): ${found === 'yes' ? 'purserd, trusts this computer' : found === 'refused' ? 'purserd, does not trust this computer' : found === 'token' ? 'purserd, wants a pairing code' : 'no purserd'}`)
        if (stopped) return
        if (found === 'yes' || found === 'refused') startLink({ id, name: server.name, url, discovered: true }, null)
      }
      for (const [id, link] of links) {
        if (link.config.discovered && !seen.has(id)) {
          link.stop()
          links.delete(id)
          for (const key of announced) if (key.startsWith(`${id}:`)) announced.delete(key)
        }
      }
      await changed()
    })()
      .catch((error: unknown) => orca.log(`could not look for servers: ${String(error)}`))
      .finally(() => {
        discovering = null
      })
    return discovering
  }

  orca.panels.handle('remote.add', async ({ name: rawName, code }) => {
    const parsed = parseConnectionCode(typeof code === 'string' ? code : '')
    if (!parsed) {
      throw invalid('Paste the whole line that purser pair prints on the server (purserd+http://…#…). Only private addresses, such as Tailscale ones, are accepted.')
    }
    if (protection === 'unavailable') throw invalid('This machine has no key store to keep the server token in.')
    const name = (typeof rawName === 'string' ? rawName.trim() : '').slice(0, 60) || new URL(parsed.url).hostname
    if ([...links.values()].some((link) => link.config.url === parsed.url)) throw invalid(`${parsed.url} is already paired.`)
    const config = { id: randomUUID(), name, url: parsed.url }
    await orca.secrets.set(remoteTokenKey(config.id), parsed.token)
    startLink(config, parsed.token)
    await saveRemotes()
    return changed()
  })

  orca.panels.handle('remote.remove', async ({ id }) => {
    const link = linkFor(id)
    if (link.config.discovered) throw invalid(`${link.config.name} comes from the servers paired in Orca; it goes away when you unpair it there.`)
    link.stop()
    links.delete(link.config.id)
    for (const key of announced) if (key.startsWith(`${link.config.id}:`)) announced.delete(key)
    await orca.secrets.delete(remoteTokenKey(link.config.id))
    await saveRemotes()
    return changed()
  })

  orca.panels.handle('remote.secret.save', async ({ remoteId, name: rawName, value: rawValue, project }) => {
    const link = linkFor(remoteId)
    const name = checkedName(rawName)
    const value = cleanValue(typeof rawValue === 'string' ? rawValue : '')
    if (!value) throw invalid('Paste the value to store.')
    await link.call('/set', { name, value, project: checkedProject(project) })
    return changed()
  })

  orca.panels.handle('remote.secret.delete', async ({ remoteId, name, project }) => {
    await linkFor(remoteId).call('/unset', { name: checkedName(name), project: checkedProject(project) })
    return changed()
  })

  orca.panels.handle('remote.discover', async () => {
    await discover()
    return state()
  })

  orca.panels.handle('remote.ask.decline', async ({ remoteId, id }) => {
    await linkFor(remoteId).call('/decline', { id: String(id) })
    return changed()
  })

  // --- The `purser` command ----------------------------------------------------------------

  async function handle(request: Request, { signal }: { signal: AbortSignal }): Promise<Record<string, unknown>> {
    await store.ready()
    const project = checkedProject(request.project)
    if (request.op === 'list') {
      return {
        project,
        secrets: store.visible(project).map(({ name, short, project: owner }) => ({ name, short, project: owner?.name ?? null })),
        waiting: [...asks.values()].map((ask) => ask.name)
      }
    }
    if (request.op === 'env') {
      const wanted = Array.isArray(request.names)
        ? request.names.filter((name): name is string => typeof name === 'string')
        : undefined
      const { values, missing, ids } = await store.valuesFor(project, wanted)
      void store.markUsed(ids).then(changed, () => undefined)
      return { values, missing }
    }
    if (request.op === 'need') {
      const name = checkedName(request.name)
      if (store.resolve(name, project)) return { status: 'available' }
      if (protection === 'unavailable') throw new Error('this machine has no key store, so Purser cannot store secrets')
      let ask = [...asks.values()].find((entry) => entry.name === name && entry.project?.key === project?.key)
      if (!ask) {
        const reason = typeof request.reason === 'string' ? request.reason.slice(0, 300) : ''
        const from = typeof request.from === 'string' && request.from ? request.from.slice(0, 80) : 'An agent'
        ask = { id: randomUUID(), name, reason, from, project, at: Date.now(), settle: new Set() }
        asks.set(ask.id, ask)
        void orca.host
          .call('notifications.show', {
            title: `${from} needs ${name}`,
            body: reason ? `${reason} Paste it in the Purser panel.` : 'Paste it in the Purser panel.'
          })
          .catch(() => undefined)
        await changed()
        // Next to the conversation, with the field ready: no hunting for the panel.
        void openPanel()
      }
      const waitingOn = ask
      // The request outlives this connection: if the command line gives up, the panel still asks.
      const outcome = await new Promise<'provided' | 'declined' | 'gone'>((resolve) => {
        const done = (result: 'provided' | 'declined'): void => resolve(result)
        waitingOn.settle.add(done)
        signal.addEventListener('abort', () => {
          waitingOn.settle.delete(done)
          resolve('gone')
        })
      })
      return { status: outcome }
    }
    throw new Error(`unknown request "${request.op}"`)
  }

  // --- Hooks ---------------------------------------------------------------------------------

  // New agents get where the command lives and how to use it, so nothing has to be installed
  // for agents Orca starts. No secret value goes into an agent's environment.
  orca.hooks.on('agent.launch.before', (event, next) =>
    next({
      ...event,
      command: withInstructions(event.agent, event.command),
      env: { ...event.env, PURSER_CLI: launcherPath() }
    })
  )

  // Claude Code waits for this answer, so a command that reads a secret the shell does not have
  // is turned back with how to run it. Without it the command would run with an empty variable.
  orca.hooks.on('agent.tool.before', (event) => {
    if (!SHELL_TOOLS.has(event.tool)) return
    const input = event.input as { command?: unknown } | null
    const command = Array.isArray(input?.command) ? input.command.join(' ') : input?.command
    // Already going through Purser: by name, by the full path, or by $PURSER_CLI.
    if (typeof command !== 'string' || /(^|[\s/;&|("'])purser["']?(\s|$)|\$\{?PURSER_CLI\b/.test(command)) return
    const name = store.names().find((entry) => referencesName(command, entry))
    if (!name) return
    return {
      deny:
        `$${name} is kept in Purser and is not in this shell's environment. ` +
        `Run the command through Purser, writing the secret as {{${name}}}: ` +
        `purser run -- curl -H "Authorization: Bearer {{${name}}}" https://api.example.com ` +
        `(or keep $${name} and single-quote the script: purser run -- sh -c '...$${name}...'). ` +
        `If purser is not on PATH, use "$PURSER_CLI" or ~/.purser/bin/purser. Never print the value.`
    }
  })

  // The panel groups secrets around the project of the focused workspace.
  orca.events.on('workspace.changed', async ({ context }) => {
    let next: Project | null = null
    if (context?.workspaceId) {
      const { workspaces } = await orca.host.call('workspace.list').catch(() => ({ workspaces: [] }))
      const focused = workspaces.find((row) => row.id === context.workspaceId)
      if (focused?.path && (focused.hostId === 'local' || focused.hostId === null)) next = projectOf(focused.path)
    }
    if (next?.key === currentProject?.key) return
    currentProject = next
    await changed()
  })

  // --- Start -----------------------------------------------------------------------------------

  protection = await orca.host
    .call('secrets.protection')
    .then((result) => result.status)
    .catch(() => 'os-keyring' as const)
  await store.ready().catch((error: unknown) => orca.log(`could not read stored secrets: ${String(error)}`))
  const paired = await orca.storage.get(REMOTES).catch(() => null)
  for (const config of Array.isArray(paired) ? (paired as RemoteConfig[]) : []) {
    const token = await orca.secrets.get(remoteTokenKey(config.id)).catch(() => null)
    if (token && config?.id && config.url) startLink(config, token)
  }
  void discover()
  const discoverTimer = setInterval(() => void discover(), DISCOVER_EVERY_MS)
  discoverTimer.unref?.()
  await refreshLauncher().catch((error: unknown) => orca.log(`could not write the purser launcher: ${String(error)}`))
  server = await serve(socket, handle, (message) => orca.log(message)).catch((error: unknown) => {
    orca.log(`could not open ${socket}: ${String(error)}`)
    return null
  })
  if (!server) orca.log(`not serving on ${socket}: another Purser already is, or it could not be opened`)
  void changed().catch(() => undefined)

  shutdown = async () => {
    stopped = true
    clearInterval(discoverTimer)
    for (const link of links.values()) link.stop()
    links.clear()
    for (const ask of asks.values()) for (const done of ask.settle) done('declined')
    asks.clear()
    await stop(server, socket)
    server = null
  }
}

export async function deactivate(): Promise<void> {
  await shutdown?.()
  shutdown = null
}
