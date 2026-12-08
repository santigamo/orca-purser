// How the Purser panel on the person's computer reaches purserd: HTTP on the server's private
// network address (Tailscale). Who may connect is decided one of two ways:
//   - Tailscale identity (PURSER_TRUST_LOGIN): purserd asks tailscaled who the caller is and only
//     takes the person's own untagged devices. Nothing to pair: the panel finds the server itself.
//     The server's own processes (agents included) are a tagged node, so they are turned away.
//   - A token (`purser pair`), for networks without that.
// Only the control side goes over it: what is stored
// (names, never values), what agents ask for, and storing, removing or declining. Values are only
// ever read through the local socket, by `purser run` on this machine, so even with the token a
// caller elsewhere cannot read a secret back.
//
//   GET  /state    { host, secrets: [{ name, project, short, updatedAt }], asks: [...] }
//   GET  /events   Server-sent events: `state` with the same body, now and after every change
//   POST /set      { name, project, value }
//   POST /unset    { name, project }
//   POST /decline  { id }
import { execFile } from 'node:child_process'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import { chmod, open, readFile } from 'node:fs/promises'
import { join } from 'node:path'

const MAX_BODY_BYTES = 256 * 1024
const HEARTBEAT_MS = 25_000
const RETRY_LISTEN_MS = 5_000

/** The token in `dir`/remote.token, made on first use. Only this user can read it. */
export async function tokenFor(dir) {
  const path = join(dir, 'remote.token')
  const existing = await readFile(path, 'utf8').catch((error) => (error.code === 'ENOENT' ? null : Promise.reject(error)))
  if (existing && /^[0-9a-f]{64}$/.test(existing.trim())) {
    await chmod(path, 0o600)
    return existing.trim()
  }
  const token = randomBytes(32).toString('hex')
  const handle = await open(path, 'w', 0o600)
  try {
    await handle.writeFile(`${token}\n`)
  } finally {
    await handle.close()
  }
  return token
}

/** What the person pastes into the panel: where purserd listens and its token, in one line. */
export function connectionCode(listen, token) {
  return `purserd+http://${listen}#${token}`
}

function parseListen(listen) {
  const match = /^([0-9.]+|\[[0-9a-fA-F:]+\]):(\d{1,5})$/.exec(listen)
  if (!match) throw new Error(`PURSER_LISTEN must be <ip>:<port>, such as 100.64.0.1:7461, not "${listen}"`)
  const port = Number(match[2])
  if (port < 1 || port > 65535) throw new Error(`bad port in PURSER_LISTEN: ${match[2]}`)
  return { host: match[1].replace(/^\[|\]$/g, ''), port }
}

const digest = (text) => createHash('sha256').update(text).digest()

const WHOIS_CACHE_MS = 60_000

/**
 * A check of the caller by Tailscale identity: an untagged device of `login`. Servers carry tags,
 * so this machine itself, other servers and devices shared with other people are all refused.
 * Answers are remembered for a minute per address; a failed lookup refuses.
 */
export function tailscaleTrust({ login, bin = 'tailscale', log = () => undefined }) {
  const cache = new Map()
  const lookup = (ip) =>
    new Promise((resolve) => {
      execFile(bin, ['whois', '--json', ip], { timeout: 3_000 }, (error, stdout) => {
        if (error) {
          log(`tailscale whois ${ip} failed: ${error.message.split('\n')[0]}`)
          // No answer at all (tailscale missing, slow or restarting) is a hiccup, not a verdict.
          const hiccup = error.killed || error.code === 'ENOENT' || error.code === 'EACCES'
          return resolve({ ok: false, who: 'unknown', hiccup })
        }
        try {
          const info = JSON.parse(String(stdout))
          const tags = info?.Node?.Tags ?? []
          const who = info?.UserProfile?.LoginName ?? 'unknown'
          // Only a real, empty tag list counts as untagged: anything odd refuses.
          const untagged = Array.isArray(tags) && tags.length === 0
          resolve({ ok: untagged && who === login, who: untagged ? who : String(tags) })
        } catch {
          resolve({ ok: false, who: 'unknown' })
        }
      })
    })
  return async (rawIp) => {
    const ip = String(rawIp ?? '').replace(/^::ffff:/, '')
    if (!ip || ip.startsWith('-')) return { ok: false, who: 'unknown' }
    const hit = cache.get(ip)
    if (hit && hit.until > Date.now()) return hit.answer
    const answer = await lookup(ip)
    if (answer.hiccup) return answer
    cache.set(ip, { answer, until: Date.now() + WHOIS_CACHE_MS })
    if (!answer.ok) log(`refused ${ip} (${answer.who})`)
    return answer
  }
}

/** Every answer says it is purserd, so the panel never mistakes another service for it. */
const OURS = { 'x-purser': '1' }

function send(response, status, body) {
  response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...OURS })
  response.end(JSON.stringify(body))
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    request.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('request too large'), { status: 413 }))
        request.destroy()
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'))
      } catch {
        reject(Object.assign(new Error('bad JSON'), { status: 400 }))
      }
    })
    request.on('error', reject)
  })
}

export async function serveRemote(core, { listen, token = null, trust = null, log = () => undefined }) {
  if (!token && !trust) throw new Error('serveRemote needs a token or a trust check')
  const { host, port } = parseListen(listen)
  const expected = token ? digest(`Bearer ${token}`) : null
  const streams = new Set()

  const server = createServer(async (request, response) => {
    // Browsers on a trusted device pass the address check too, so a web page could send requests
    // here. Pages always send Origin, cannot add X-Purser without a preflight we never answer,
    // and after DNS rebinding they name another Host: any of the three turns them away.
    if (request.headers.origin !== undefined || request.headers['x-purser'] !== '1' || request.headers.host !== `${host}:${port}`) {
      send(response, 403, { error: 'not a Purser panel' })
      return
    }
    if (request.method === 'POST' && !/^application\/json(;|$)/.test(String(request.headers['content-type'] ?? ''))) {
      send(response, 415, { error: 'send JSON' })
      return
    }
    if (trust) {
      const { ok, hiccup } = await trust(request.socket.remoteAddress)
      if (hiccup) {
        send(response, 503, { error: 'could not ask Tailscale who this is; try again' })
        return
      }
      if (!ok) {
        send(response, 403, { error: 'this device is not one purserd trusts' })
        return
      }
    } else if (!timingSafeEqual(digest(request.headers.authorization ?? ''), expected)) {
      // Same length on both sides, so the comparison takes the same time whatever was sent.
      send(response, 401, { error: 'wrong or missing token' })
      return
    }
    const path = (request.url ?? '').split('?')[0]
    try {
      if (request.method === 'GET' && path === '/state') return send(response, 200, core.snapshot())
      if (request.method === 'GET' && path === '/events') {
        response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive', ...OURS })
        const open = () => !response.destroyed && !response.writableEnded
        const push = (state) => {
          if (open()) response.write(`event: state\ndata: ${JSON.stringify(state)}\n\n`)
        }
        push(core.snapshot())
        const unsubscribe = core.subscribe(push)
        const beat = setInterval(() => open() && response.write(': still here\n\n'), HEARTBEAT_MS)
        streams.add(response)
        let gone = false
        // The response, not the request, is what closes when the panel goes away.
        const cleanup = () => {
          if (gone) return
          gone = true
          clearInterval(beat)
          unsubscribe()
          streams.delete(response)
        }
        response.on('close', cleanup)
        response.on('error', cleanup)
        return
      }
      if (request.method === 'POST' && path === '/set') {
        const { name, project, value } = await readBody(request)
        await core.store(name, project ?? null, value)
        return send(response, 200, core.snapshot())
      }
      if (request.method === 'POST' && path === '/unset') {
        const { name, project } = await readBody(request)
        await core.unstore(name, project ?? null)
        return send(response, 200, core.snapshot())
      }
      if (request.method === 'POST' && path === '/decline') {
        const { id } = await readBody(request)
        core.decline(String(id))
        return send(response, 200, core.snapshot())
      }
      send(response, 404, { error: 'not found' })
    } catch (error) {
      send(response, error.status ?? 400, { error: error instanceof Error ? error.message : String(error) })
    }
  })
  server.headersTimeout = 10_000
  server.requestTimeout = 30_000

  // At boot the private address may come up after purserd: keep trying, the local socket works meanwhile.
  let stopped = false
  let retry
  const listenOnce = () =>
    new Promise((resolve) => {
      const onError = (error) => {
        server.off('listening', onListening)
        if (stopped) return resolve()
        log(`cannot listen on ${host}:${port} yet (${error.code ?? error.message}); trying again`)
        retry = setTimeout(() => listenOnce().then(resolve), RETRY_LISTEN_MS)
      }
      const onListening = () => {
        server.off('error', onError)
        log(`panel connections on ${host}:${port}`)
        resolve()
      }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(port, host)
    })
  const listening = listenOnce()
  // Do not hold up the local socket while the address is missing.
  await Promise.race([listening, new Promise((resolve) => setTimeout(resolve, 1000))])

  return {
    listening,
    address: () => server.address(),
    close: () =>
      new Promise((resolve) => {
        stopped = true
        clearTimeout(retry)
        for (const stream of streams) stream.destroy()
        if (!server.listening) return resolve()
        server.close(() => resolve())
        server.closeAllConnections?.()
      })
  }
}
