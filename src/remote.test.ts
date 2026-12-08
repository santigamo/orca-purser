// purserd's line to the panel (daemon/remote.mjs) and the worker's end of it (remote.ts), over
// real HTTP on 127.0.0.1, with the `purser` command on the server side.
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { request } from 'node:http'
import { connect as connectSocket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, assert, beforeEach, test } from 'orca/testing'
// @ts-expect-error plain JavaScript, no declaration file
import { main as cli } from '../cli/purser.mjs'
// @ts-expect-error plain JavaScript, no declaration file
import { start } from '../daemon/purserd.mjs'
import { parseConnectionCode, RemoteLink } from './remote'

const TOKEN = 'sk_live_0123456789abcdefXYZ'

let home = ''
let port = 0
let running: { stop: () => Promise<void>; remote: { listening: Promise<void> } } | null = null
let links: RemoteLink[] = []

beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), 'purser-remote-')))
  port = 20_000 + Math.floor(Math.random() * 40_000)
})
afterEach(async () => {
  for (const link of links) link.stop()
  links = []
  await running?.stop()
  running = null
  await rm(home, { recursive: true, force: true })
})

const env = (extra: Record<string, string> = {}) => ({
  ...process.env,
  PURSER_HOME_DIR: home,
  PURSER_SOCK: '',
  PURSER_SSH_HOST: 'test-host',
  PURSER_LISTEN: `127.0.0.1:${port}`,
  ...extra
})

async function up() {
  running = await start(env(), () => undefined)
  await running!.remote.listening
}

function io(options: { cwd?: string; stdin?: string; env?: Record<string, string> } = {}) {
  const out: string[] = []
  const err: string[] = []
  return {
    env: env(options.env),
    cwd: options.cwd ?? home,
    out: (text: string) => out.push(text),
    err: (text: string) => err.push(text),
    isTTY: false,
    readStdin: async () => options.stdin ?? '',
    readSecret: async () => options.stdin ?? '',
    stdout: () => out.join(''),
    stderr: () => err.join('')
  }
}

async function pairCode(): Promise<string> {
  const call = io()
  assert.equal(await cli(['pair'], call), 0)
  return call.stdout().trim()
}

function http(
  method: string,
  path: string,
  token: string | null,
  body?: unknown,
  headers: Record<string, string> = { 'x-purser': '1', 'content-type': 'application/json' }
): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? '' : JSON.stringify(body)
    const req = request(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers }
    })
    req.on('error', reject)
    req.on('response', (response) => {
      let text = ''
      response.on('data', (chunk) => (text += chunk))
      response.on('end', () => resolve({ status: response.statusCode ?? 0, body: text ? JSON.parse(text) : null }))
    })
    req.end(payload)
  })
}

async function link(code: string): Promise<RemoteLink> {
  const parsed = parseConnectionCode(code)!
  let changed = () => undefined as void
  const connected = new Promise<void>((resolve) => (changed = resolve))
  const made = new RemoteLink({ id: 'r1', name: 'test-vps', url: parsed.url }, parsed.token, (l) => {
    if (l.status === 'connected') changed()
  })
  links.push(made)
  made.start()
  await connected
  return made
}

const until = async (check: () => boolean, ms = 3000) => {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out')
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

test('pair prints a code the panel accepts, and the token file is private', async () => {
  await up()
  const code = await pairCode()
  const parsed = parseConnectionCode(code)
  assert.ok(parsed, code.replace(/#.*/, '#…'))
  assert.equal(parsed!.url, `http://127.0.0.1:${port}`)
  const token = (await readFile(join(home, '.purser', 'remote.token'), 'utf8')).trim()
  assert.equal(parsed!.token, token)
  assert.equal(parseConnectionCode('purserd+http://example.com:1#abc'), null)
})

test('without the token nothing answers; with it, names come back and values never do', async () => {
  await up()
  await cli(['set', 'STRIPE_KEY', '--stdin'], io({ stdin: TOKEN }))
  assert.equal((await http('GET', '/state', null)).status, 401)
  assert.equal((await http('GET', '/state', 'f'.repeat(64))).status, 401)
  const token = parseConnectionCode(await pairCode())!.token
  const state = await http('GET', '/state', token)
  assert.equal(state.status, 200)
  assert.equal(state.body.host, 'test-host')
  assert.deepEqual(state.body.secrets.map((row: { name: string }) => row.name), ['STRIPE_KEY'])
  assert.ok(!JSON.stringify(state.body).includes(TOKEN))
  assert.equal((await http('POST', '/env', token, {})).status, 404, 'values are only read through the local socket')
})

test('with a panel connected, need waits for its answer and the agent goes on', async () => {
  const dir = join(home, 'acme-api')
  await mkdir(dir)
  execFileSync('git', ['init', '-q', dir])
  await up()
  const remote = await link(await pairCode())

  const agent = io({ cwd: dir })
  const waiting = cli(['need', 'OPENAI_API_KEY', 'to', 'summarise'], agent)
  await until(() => (remote.snapshot?.asks.length ?? 0) === 1)
  const ask = remote.snapshot!.asks[0]
  assert.equal(ask.name, 'OPENAI_API_KEY')
  assert.equal(ask.project?.key, dir)
  assert.equal(ask.reason, 'to summarise')

  await remote.call('/set', { name: 'OPENAI_API_KEY', value: 'sk-proj-abcdef123456', project: ask.project })
  assert.equal(await waiting, 0)
  assert.match(agent.stdout(), /was just stored/)
  await until(() => remote.snapshot!.asks.length === 0)
  assert.deepEqual(remote.snapshot!.secrets.map((row) => [row.name, row.project?.key]), [['OPENAI_API_KEY', dir]])

  const run = io({ cwd: dir })
  await cli(['run', '--', 'sh', '-c', 'test "$OPENAI_API_KEY" = sk-proj-abcdef123456 && echo ok'], run)
  assert.equal(run.stdout(), 'ok\n')
})

test('a declined ask tells the agent not to ask again', async () => {
  await up()
  const remote = await link(await pairCode())
  const agent = io()
  const waiting = cli(['need', 'GH_TOKEN'], agent)
  await until(() => (remote.snapshot?.asks.length ?? 0) === 1)
  await remote.call('/decline', { id: remote.snapshot!.asks[0].id })
  assert.equal(await waiting, 77)
})

test('if the agent stops waiting, the ask stays open in the panel', async () => {
  await up()
  const remote = await link(await pairCode())
  const agent = io({ env: { PURSER_WAIT_SECONDS: '0.3' } })
  assert.equal(await cli(['need', 'GH_TOKEN'], agent), 75)
  assert.match(agent.stderr(), /still waiting/)
  assert.equal(remote.snapshot!.asks.length, 1)
})

test('with no panel connected, need answers at once with the ssh command', async () => {
  await up()
  const agent = io()
  const started = Date.now()
  assert.equal(await cli(['need', 'GH_TOKEN'], agent), 75)
  assert.ok(Date.now() - started < 2000)
  assert.match(agent.stderr(), /ssh -t test-host/)
})

test('an ask from a project that is not on the server is refused', async () => {
  await up()
  const socketAsk = (project: unknown) =>
    new Promise<string>((resolve) => {
      // What a forged command could send: any path, any name.
      const socket = connectSocket(join(home, '.purser', 'purser.sock'))
      let text = ''
      socket.on('data', (chunk) => (text += chunk))
      socket.on('close', () => resolve(text))
      socket.write(`${JSON.stringify({ op: 'need', name: 'API_KEY', project })}\n`)
    })
  const answer = JSON.parse(await socketAsk({ key: join(home, 'no-such-repo'), name: 'personal' }))
  assert.equal(answer.ok, false)
  assert.match(answer.error, /not a Git repository on this server/)
})

test('a wrong token shows as refused, and the link comes back when the server returns', async () => {
  await up()
  const code = await pairCode()
  const parsed = parseConnectionCode(code)!
  const wrong = new RemoteLink({ id: 'w', name: 'test-vps', url: parsed.url }, 'a'.repeat(64), () => undefined)
  links.push(wrong)
  wrong.start()
  await until(() => wrong.status === 'unauthorized')

  const good = await link(code)
  await running!.stop()
  running = null
  await until(() => good.status === 'offline')
  await up()
  await until(() => good.status === 'connected', 8000)
})

// --- Second round: what the review found -------------------------------------------------------

import { createServer as createTcpServer } from 'node:net'
import { basename } from 'node:path'
import { mockHost, mountWorker } from 'orca/testing'
import * as worker from './worker'

test('stopping a link while it connects hangs up at once', async () => {
  let connections = 0
  const silent = createTcpServer((socket) => {
    connections += 1
    // Read, or a paused socket never sees the other side hang up.
    socket.resume()
    socket.on('close', () => (connections -= 1))
  })
  await new Promise<void>((resolve) => silent.listen(port, '127.0.0.1', resolve))
  try {
    const made = new RemoteLink({ id: 's', name: 'silent', url: `http://127.0.0.1:${port}` }, 'a'.repeat(64), () => undefined)
    made.start()
    await until(() => connections === 1)
    made.stop()
    await until(() => connections === 0, 1000)
  } finally {
    silent.close()
  }
})

test('when the last panel goes away, a waiting agent gets the ssh command instead of waiting on', async () => {
  running = await start(env({ PURSER_PANEL_GRACE_MS: '100' }), () => undefined)
  await running!.remote.listening
  const remote = await link(await pairCode())
  const agent = io()
  const waiting = cli(['need', 'GH_TOKEN'], agent)
  await until(() => (remote.snapshot?.asks.length ?? 0) === 1)
  remote.stop()
  assert.equal(await waiting, 75)
  assert.match(agent.stderr(), /ssh -t test-host/)
})

test('the project name shown is the folder on the server, not what the agent sent', async () => {
  const dir = join(home, 'acme-api')
  await mkdir(dir)
  execFileSync('git', ['init', '-q', dir])
  await up()
  const remote = await link(await pairCode())
  const forged = new Promise<string>((resolve) => {
    const socket = connectSocket(join(home, '.purser', 'purser.sock'))
    let text = ''
    socket.on('data', (chunk) => (text += chunk))
    socket.on('close', () => resolve(text))
    socket.write(`${JSON.stringify({ op: 'need', name: 'STRIPE_API_KEY', project: { key: dir, name: 'my-personal-project' } })}\n`)
  })
  await until(() => (remote.snapshot?.asks.length ?? 0) === 1)
  assert.equal(remote.snapshot!.asks[0].project?.name, basename(dir))
  await remote.call('/decline', { id: remote.snapshot!.asks[0].id })
  await forged
})

test('a restart while an agent waits reads as a restart, never as declined', async () => {
  await up()
  const remote = await link(await pairCode())
  const agent = io()
  const waiting = cli(['need', 'GH_TOKEN'], agent)
  await until(() => (remote.snapshot?.asks.length ?? 0) === 1)
  await running!.stop()
  running = null
  const code = await waiting
  assert.notEqual(code, 77)
  assert.ok(code === 69 || code === 75, `exit ${code}`)
})

test('two panels see the same ask, and either one answering frees the agent', async () => {
  await up()
  const code = await pairCode()
  const first = await link(code)
  const second = await link(code)
  const agent = io()
  const waiting = cli(['need', 'GH_TOKEN'], agent)
  await until(() => (first.snapshot?.asks.length ?? 0) === 1 && (second.snapshot?.asks.length ?? 0) === 1)
  await second.call('/set', { name: 'GH_TOKEN', value: 'ghp_abcdef123456', project: null })
  assert.equal(await waiting, 0)
  await until(() => first.snapshot!.asks.length === 0 && first.snapshot!.secrets.length === 1)
})

test('pair without a listening purserd says how to turn it on', async () => {
  running = await start(env({ PURSER_LISTEN: '' }), () => undefined)
  const call = io({ env: { PURSER_LISTEN: '' } })
  assert.equal(await cli(['pair'], call), 69)
  assert.match(call.stderr(), /--listen/)
})

test('a public address is refused as a connection code', () => {
  const token = 'a'.repeat(64)
  assert.equal(parseConnectionCode(`purserd+http://8.8.8.8:7461#${token}`), null)
  assert.equal(parseConnectionCode(`purserd+http://100.200.1.1:7461#${token}`), null, 'outside 100.64.0.0/10')
  assert.ok(parseConnectionCode(`purserd+http://100.88.0.12:7461#${token}`))
  assert.ok(parseConnectionCode(`purserd+http://192.168.1.5:7461#${token}`))
})

test('the worker pairs, keeps the token out of its storage and the panel, answers, and unpairs', async () => {
  await up()
  const code = await pairCode()
  const token = parseConnectionCode(code)!.token
  const host = mockHost({
    capabilities: ['secrets:own', 'storage:own', 'notifications:show', 'workspace:read'],
    results: { 'secrets.protection': { status: 'os-keyring' } }
  })
  process.env.PURSER_ORCA_CLI = '/usr/bin/false'
  const socketHome = await realpath(await mkdtemp(join(tmpdir(), 'purser-mac-')))
  process.env.PURSER_HOME_DIR = socketHome
  const mounted = await mountWorker(worker, { host, hooks: ['agent.launch.before', 'agent.tool.before'], commands: ['purser.status', 'purser.setupOutside', 'purser.removeOutside'] })
  try {
    await assert.rejects(mounted.request('remote.add', { name: 'x', code: code.replace('127.0.0.1', '8.8.8.8') }), () => true)
    let state = await mounted.request('remote.add', { name: 'test-vps', code })
    assert.equal(state.remotes.length, 1)
    assert.ok(!JSON.stringify(state).includes(token), 'the panel never gets the token')
    const data = host.data()
    assert.ok(!JSON.stringify(data.storage).includes(token), 'the token is not in plain storage')
    assert.ok(Object.values(data.secrets).includes(token), 'the token is in the encrypted secrets')

    const id = state.remotes[0].id
    const until2 = async () => {
      for (let i = 0; i < 150; i += 1) {
        state = await mounted.request('state.get')
        if (state.remotes[0]?.status === 'connected') return
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
      throw new Error('never connected')
    }
    await until2()
    state = await mounted.request('remote.secret.save', { remoteId: id, name: 'gh token', value: 'ghp_abcdef123456', project: null })
    const shown = await mounted.request('state.get')
    assert.ok(!JSON.stringify(shown).includes('ghp_abcdef123456'), 'no value comes back to the panel')
    const run = io()
    await cli(['run', '--', 'sh', '-c', 'test "$GH_TOKEN" = ghp_abcdef123456 && echo ok'], run)
    assert.equal(run.stdout(), 'ok\n')

    state = await mounted.request('remote.remove', { id })
    assert.deepEqual(state.remotes, [])
    assert.ok(!Object.values(host.data().secrets).includes(token), 'unpairing forgets the token')
  } finally {
    await mounted.deactivate()
    delete process.env.PURSER_HOME_DIR
    await rm(socketHome, { recursive: true, force: true })
  }
})

// --- Trust by Tailscale identity, and servers found through Orca ------------------------------

import { chmod as chmodFile, writeFile as writeFileAsync } from 'node:fs/promises'
import { pairedServers, probe } from './discover'

/** A stand-in `tailscale` that answers `whois` with whatever the test put in `answer`. */
async function fakeTailscale(answer: unknown, fails = false): Promise<string> {
  const json = join(home, 'whois.json')
  await writeFileAsync(json, JSON.stringify(answer))
  const bin = join(home, 'tailscale')
  await writeFileAsync(bin, fails ? '#!/bin/sh\necho "no tailscaled" >&2\nexit 1\n' : `#!/bin/sh\ncat '${json}'\n`)
  await chmodFile(bin, 0o755)
  return bin
}

const me = { Node: { Name: 'my-mac', Tags: null }, UserProfile: { LoginName: 'me@example.com' } }

async function upTrusting(bin: string) {
  running = await start(env({ PURSER_TRUST_LOGIN: 'me@example.com', PURSER_TAILSCALE: bin }), () => undefined)
  await running!.remote.listening
}

test('purserd takes the trusted login\'s untagged device, with no token at all', async () => {
  await upTrusting(await fakeTailscale(me))
  const state = await http('GET', '/state', null)
  assert.equal(state.status, 200)
  const pair = io({ env: { PURSER_TRUST_LOGIN: 'me@example.com' } })
  assert.equal(await cli(['pair'], pair), 0)
  assert.match(pair.stdout(), /Nothing to pair/)
  await assert.rejects(readFile(join(home, '.purser', 'remote.token'))) // no token is made
})

test('a tagged node, another login or a failed lookup is refused', async () => {
  for (const [answer, fails] of [
    [{ Node: { Tags: ['tag:server'] }, UserProfile: { LoginName: 'me@example.com' } }, false],
    [{ Node: { Tags: null }, UserProfile: { LoginName: 'someone@else.com' } }, false],
    [me, true]
  ] as const) {
    await upTrusting(await fakeTailscale(answer, fails))
    assert.equal((await http('GET', '/state', null)).status, 403, JSON.stringify(answer))
    assert.equal((await http('POST', '/set', null, { name: 'X_KEY', value: 'abcdef123456' })).status, 403)
    await running!.stop()
    running = null
  }
})

test('Orca\'s paired servers with a private address are the ones looked at', async () => {
  const run = async () => ({
    ok: true,
    result: {
      environments: [
        { id: 'e1', name: 'client-vps', endpoints: [{ endpoint: 'ws://100.88.0.12:6768' }] },
        { id: 'e2', name: 'tunnel', endpoints: [{ endpoint: 'ws://127.0.0.1:56664/' }] },
        { id: 'e3', name: 'public', endpoints: [{ endpoint: 'ws://8.8.8.8:6768' }] }
      ]
    }
  })
  assert.deepEqual(await pairedServers(run), [{ envId: 'e1', name: 'client-vps', ip: '100.88.0.12' }])
  assert.equal((await pairedServers(run, { allowLoopback: true }))!.length, 2)
  assert.equal(await pairedServers(async () => ({ ok: false })), null, 'Orca not answering is not "no servers"')
  const lan = async () => ({ ok: true, result: { environments: [{ id: 'e4', name: 'lan', endpoints: [{ endpoint: 'ws://192.168.1.20:6768' }] }] } })
  assert.deepEqual(await pairedServers(lan), [], 'a LAN address is never looked at without a token')
})

test('probe tells a trusting purserd, a refusing one, a token one and nothing apart', async () => {
  assert.equal(await probe(`http://127.0.0.1:${port}`, 500), 'no')
  await up()
  assert.equal(await probe(`http://127.0.0.1:${port}`), 'token')
  await running!.stop()
  await upTrusting(await fakeTailscale(me))
  assert.equal(await probe(`http://127.0.0.1:${port}`), 'yes')
  await running!.stop()
  await upTrusting(await fakeTailscale({ Node: { Tags: ['tag:server'] }, UserProfile: {} }))
  assert.equal(await probe(`http://127.0.0.1:${port}`), 'refused')
})

test('the worker finds a server paired in Orca and answers its agents, with nothing pasted', async () => {
  await upTrusting(await fakeTailscale(me))
  const orcaCli = join(home, 'orca')
  const list = { ok: true, result: { environments: [{ id: 'env-1', name: 'client-vps', endpoints: [{ endpoint: `ws://127.0.0.1:6768` }] }] } }
  await writeFileAsync(orcaCli, `#!/bin/sh\nif [ "$1" = environment ]; then printf '%s' '${JSON.stringify(list)}'; else echo '{"ok":false}'; fi\n`)
  await chmodFile(orcaCli, 0o755)
  const saved = { cli: process.env.PURSER_ORCA_CLI, port: process.env.PURSER_REMOTE_PORT, loop: process.env.PURSER_DISCOVER_LOOPBACK, home: process.env.PURSER_HOME_DIR }
  const socketHome = await realpath(await mkdtemp(join(tmpdir(), 'purser-mac-')))
  Object.assign(process.env, { PURSER_ORCA_CLI: orcaCli, PURSER_REMOTE_PORT: String(port), PURSER_DISCOVER_LOOPBACK: '1', PURSER_HOME_DIR: socketHome })
  const host = mockHost({
    capabilities: ['secrets:own', 'storage:own', 'notifications:show', 'workspace:read'],
    results: { 'secrets.protection': { status: 'os-keyring' } }
  })
  const mounted = await mountWorker(worker, { host, hooks: ['agent.launch.before', 'agent.tool.before'], commands: ['purser.status', 'purser.setupOutside', 'purser.removeOutside'] })
  try {
    let state = await mounted.request('remote.discover')
    for (let i = 0; i < 150 && state.remotes[0]?.status !== 'connected'; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20))
      state = await mounted.request('state.get')
    }
    assert.equal(state.remotes.length, 1)
    assert.equal(state.remotes[0].name, 'client-vps')
    assert.equal(state.remotes[0].discovered, true)
    assert.equal(state.remotes[0].status, 'connected')
    assert.deepEqual(host.data().storage.remotes ?? [], [], 'a found server is not stored as paired')
    await assert.rejects(mounted.request('remote.remove', { id: state.remotes[0].id }), () => true)

    const agent = io()
    const waiting = cli(['need', 'GH_TOKEN'], agent)
    for (let i = 0; i < 150 && !state.remotes[0].asks.length; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20))
      state = await mounted.request('state.get')
    }
    assert.equal(state.remotes[0].asks[0].name, 'GH_TOKEN')
    await mounted.request('remote.secret.save', { remoteId: state.remotes[0].id, name: 'GH_TOKEN', value: 'ghp_abcdef123456', project: null })
    assert.equal(await waiting, 0)
  } finally {
    await mounted.deactivate()
    for (const [key, value] of Object.entries({ PURSER_ORCA_CLI: saved.cli, PURSER_REMOTE_PORT: saved.port, PURSER_DISCOVER_LOOPBACK: saved.loop, PURSER_HOME_DIR: saved.home })) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(socketHome, { recursive: true, force: true })
  }
})

test('a web page in a browser on a trusted device is turned away', async () => {
  await upTrusting(await fakeTailscale(me))
  const json = { 'x-purser': '1', 'content-type': 'application/json' }
  const body = { name: 'API_KEY', value: 'abcdef123456', project: null }
  // What fetch() from any page sends: an Origin, no X-Purser, a form-like content type.
  assert.equal((await http('POST', '/set', null, body, { origin: 'https://evil.example', 'content-type': 'text/plain' })).status, 403)
  assert.equal((await http('POST', '/set', null, body, { ...json, origin: 'https://evil.example' })).status, 403, 'Origin alone refuses')
  assert.equal((await http('POST', '/set', null, body, { 'content-type': 'application/json' })).status, 403, 'no X-Purser')
  assert.equal((await http('POST', '/set', null, body, { 'x-purser': '1', 'content-type': 'text/plain' })).status, 415)
  // DNS rebinding: the page's own host name arrives as Host.
  assert.equal((await http('GET', '/state', null, undefined, { 'x-purser': '1', host: 'evil.example:7461' })).status, 403)
  assert.equal((await http('POST', '/set', null, body, json)).status, 200, 'the panel itself still gets through')
})

test('when Tailscale cannot answer, the panel hears "try again", not "not allowed"', async () => {
  const slow = join(home, 'tailscale-missing')
  running = await start(env({ PURSER_TRUST_LOGIN: 'me@example.com', PURSER_TAILSCALE: slow }), () => undefined)
  await running!.remote.listening
  assert.equal((await http('GET', '/state', null)).status, 503)
  // Not remembered: once tailscale is there, the next request goes through.
  const bin = await fakeTailscale(me)
  await writeFileAsync(slow, await readFile(bin, 'utf8'))
  await chmodFile(slow, 0o755)
  assert.equal((await http('GET', '/state', null)).status, 200)
})

test('probe ignores a service on the port that is not purserd', async () => {
  const { createServer: createHttp } = await import('node:http')
  const other = createHttp((_req, res) => res.end('hello'))
  await new Promise<void>((resolve) => other.listen(port, '127.0.0.1', resolve))
  try {
    assert.equal(await probe(`http://127.0.0.1:${port}`), 'no')
  } finally {
    other.close()
  }
})
