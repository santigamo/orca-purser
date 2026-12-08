// purserd (the server daemon) and the `purser` command against it over a real socket, in a
// temporary home. Covers storing without a panel, the encrypted vault, need, and the Claude hook.
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, assert, beforeEach, test } from 'orca/testing'
// @ts-expect-error plain JavaScript, no declaration file
import { createRedactor, main as cli } from '../cli/purser.mjs'
// @ts-expect-error plain JavaScript, no declaration file
import { start } from '../daemon/purserd.mjs'

const TOKEN = 'sk_live_0123456789abcdefXYZ'

let home = ''
let running: { stop: () => Promise<void> } | null = null

beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), 'purserd-')))
})
afterEach(async () => {
  await running?.stop()
  running = null
  await rm(home, { recursive: true, force: true })
})

const env = () => ({ ...process.env, PURSER_HOME_DIR: home, PURSER_SOCK: '', PURSER_SSH_HOST: 'test-host' })

async function up() {
  running = await start(env(), () => undefined)
}

function io(options: { cwd?: string; stdin?: string; tty?: boolean } = {}) {
  const out: string[] = []
  const err: string[] = []
  return {
    env: env(),
    cwd: options.cwd ?? home,
    out: (text: string) => out.push(text),
    err: (text: string) => err.push(text),
    isTTY: options.tty ?? false,
    readStdin: async () => options.stdin ?? '',
    readSecret: async () => options.stdin ?? '',
    stdout: () => out.join(''),
    stderr: () => err.join('')
  }
}

async function repo(name: string): Promise<string> {
  const dir = join(home, name)
  await mkdir(dir)
  execFileSync('git', ['init', '-q', dir])
  return dir
}

test('stores from stdin, lists, and runs with the value hidden', async () => {
  await up()
  const set = io({ stdin: `${TOKEN}\n` })
  assert.equal(await cli(['set', 'stripe_key', '--stdin'], set), 0)
  assert.match(set.stdout(), /Stored STRIPE_KEY for every project here/)

  const list = io()
  assert.equal(await cli(['list'], list), 0)
  assert.match(list.stdout(), /STRIPE_KEY/)
  assert.ok(!list.stdout().includes(TOKEN))

  const run = io()
  assert.equal(await cli(['run', '--', 'sh', '-c', 'echo "key=$STRIPE_KEY"; echo {{STRIPE_KEY}}'], run), 0)
  assert.equal(run.stdout(), 'key=[purser:STRIPE_KEY]\n[purser:STRIPE_KEY]\n')
})

test('the vault on disk is encrypted, private, and survives a restart', async () => {
  await up()
  await cli(['set', 'STRIPE_KEY', '--stdin'], io({ stdin: TOKEN }))
  const raw = await readFile(join(home, '.purser', 'vault.enc'), 'utf8')
  assert.ok(!raw.includes(TOKEN) && !raw.includes('STRIPE_KEY'), 'names and values are both inside the ciphertext')
  assert.equal((await stat(join(home, '.purser', 'vault.key'))).mode & 0o777, 0o600)
  assert.equal((await stat(join(home, '.purser', 'vault.enc'))).mode & 0o777, 0o600)

  await running?.stop()
  await up()
  const run = io()
  assert.equal(await cli(['run', '--', 'sh', '-c', 'test "$STRIPE_KEY" = ' + TOKEN], run), 0)
})

test('a project secret wins inside its repo and stays out of others', async () => {
  const a = await repo('client-a')
  const b = await repo('client-b')
  await up()
  await cli(['set', 'API_KEY', '--stdin'], io({ stdin: 'global-value-123' }))
  await cli(['set', 'API_KEY', '--stdin', '--project', a], io({ stdin: 'project-a-value-456' }))

  const inA = io({ cwd: a })
  await cli(['run', '--', 'sh', '-c', 'test "$API_KEY" = project-a-value-456 && echo ok'], inA)
  assert.equal(inA.stdout(), 'ok\n')
  const inB = io({ cwd: b })
  await cli(['run', '--', 'sh', '-c', 'test "$API_KEY" = global-value-123 && echo ok'], inB)
  assert.equal(inB.stdout(), 'ok\n')
})

test('set refuses to read a value from a pipe unless asked to', async () => {
  await up()
  const piped = io({ stdin: TOKEN })
  assert.equal(await cli(['set', 'STRIPE_KEY'], piped), 64)
  assert.match(piped.stderr(), /hidden/)
  const typed = io({ stdin: TOKEN, tty: true })
  assert.equal(await cli(['set', 'STRIPE_KEY'], typed), 0)
})

test('need tells the agent how the person stores it, and answers once stored', async () => {
  await up()
  const first = io()
  assert.equal(await cli(['need', 'OPENAI_API_KEY', 'to', 'summarise'], first), 75)
  assert.match(first.stderr(), /ssh -t test-host \.local\/bin\/purser set OPENAI_API_KEY/)
  assert.match(first.stderr(), /never in the chat/)

  const list = io()
  await cli(['list'], list)
  assert.match(list.stdout(), /Waiting for the person to paste: OPENAI_API_KEY/)

  await cli(['set', 'OPENAI_API_KEY', '--stdin'], io({ stdin: 'sk-proj-abcdef123456' }))
  const again = io()
  assert.equal(await cli(['need', 'OPENAI_API_KEY'], again), 0)
  const after = io()
  await cli(['list'], after)
  assert.ok(!after.stdout().includes('Waiting'))
})

test('unset removes a secret', async () => {
  await up()
  await cli(['set', 'STRIPE_KEY', '--stdin'], io({ stdin: TOKEN }))
  assert.equal(await cli(['unset', 'STRIPE_KEY'], io()), 0)
  assert.equal(await cli(['unset', 'STRIPE_KEY'], io()), 78)
  const run = io()
  assert.equal(await cli(['run', '--', 'echo', '{{STRIPE_KEY}}'], run), 78)
})

test('rejects names that would steer the shell', async () => {
  await up()
  const bad = io({ stdin: 'whatever-value' })
  assert.equal(await cli(['set', 'LD_PRELOAD', '--stdin'], bad), 64)
  assert.match(bad.stderr(), /changes how the shell/)
})

test('the Claude Code hook turns back $NAME outside purser and lets the rest through', async () => {
  await up()
  await cli(['set', 'STRIPE_KEY', '--stdin'], io({ stdin: TOKEN }))
  const hookFor = async (command: string) => {
    const call = io({ stdin: JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd: home }) })
    assert.equal(await cli(['hook', 'claude'], call), 0)
    return call.stdout()
  }
  const denied = JSON.parse(await hookFor('curl -H "Authorization: Bearer $STRIPE_KEY" https://api.stripe.com'))
  assert.equal(denied.hookSpecificOutput.permissionDecision, 'deny')
  assert.match(denied.hookSpecificOutput.permissionDecisionReason, /\{\{STRIPE_KEY\}\}/)
  assert.equal(await hookFor(`purser run -- sh -c 'curl -u "$STRIPE_KEY:" https://api.stripe.com'`), '')
  assert.equal(await hookFor('echo $OTHER_THING'), '')
  const notBash = io({ stdin: JSON.stringify({ tool_name: 'Read', tool_input: { file_path: '/x' } }) })
  assert.equal(await cli(['hook', 'claude'], notBash), 0)
  assert.equal(notBash.stdout(), '')
})

test('the hook lets everything through when purserd is down', async () => {
  const call = io({ stdin: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'echo $STRIPE_KEY' } }) })
  assert.equal(await cli(['hook', 'claude'], call), 0)
  assert.equal(call.stdout(), '')
})

test('a value written in two slow pieces never gets out half shown', () => {
  const redactor = createRedactor({ STRIPE_KEY: TOKEN })
  const cut = 9
  // The stream goes quiet after the first half: settle() is what the 150 ms timer calls.
  const shown = redactor.push(`key=${TOKEN.slice(0, cut)}`) + redactor.settle()
  assert.ok(!shown.includes(TOKEN.slice(0, cut)), 'the first half stays held back')
  const rest = redactor.push(`${TOKEN.slice(cut)} done\n`) + redactor.flush()
  assert.equal(shown + rest, 'key=[purser:STRIPE_KEY] done\n')
})

test('a quiet prompt with nothing like a value goes out whole', () => {
  const redactor = createRedactor({ STRIPE_KEY: TOKEN })
  assert.equal(redactor.push('Continue? [y/N] ') + redactor.settle(), 'Continue? [y/N] ')
})

// --- Second round: what the review of the first version found ----------------------------------

// @ts-expect-error plain JavaScript, no declaration file
import { createSecretReader } from '../cli/purser.mjs'
import { createServer, connect as connectSocket } from 'node:net'
import { writeFile, chmod } from 'node:fs/promises'

test('concurrent sets and unsets all reach the disk in order', async () => {
  await up()
  const names = Array.from({ length: 12 }, (_, i) => `KEY_${i}`)
  await Promise.all([
    ...names.map((name, i) => cli(['set', name, '--stdin'], io({ stdin: `value-${i}-abcdef` }))),
    ...Array.from({ length: 6 }, () => cli(['run', '--', 'true'], io()))
  ])
  await Promise.all(names.slice(0, 4).map((name) => cli(['unset', name], io())))
  await running?.stop()
  await up()
  const list = io()
  await cli(['list'], list)
  for (const name of names.slice(4)) assert.match(list.stdout(), new RegExp(`^${name}$`, 'm'))
  for (const name of names.slice(0, 4)) assert.ok(!new RegExp(`^${name}$`, 'm').test(list.stdout()), `${name} stays removed`)
})

test('stop does not wait on a caller that keeps the socket open', async () => {
  await up()
  const idle = connectSocket(join(home, '.purser', 'purser.sock'))
  await new Promise((resolve) => idle.once('connect', resolve))
  idle.on('error', () => undefined)
  const started = Date.now()
  await running?.stop()
  running = null
  assert.ok(Date.now() - started < 1000, 'stopped promptly')
})

test('a vault without its key, or with the wrong one, refuses to start instead of starting empty', async () => {
  await up()
  await cli(['set', 'STRIPE_KEY', '--stdin'], io({ stdin: TOKEN }))
  await running?.stop()
  running = null
  const keyPath = join(home, '.purser', 'vault.key')
  const key = await readFile(keyPath)
  await rm(keyPath)
  await assert.rejects(start(env(), () => undefined), /vault.key is missing/)
  await assert.rejects(stat(keyPath)) // no new key was made
  await writeFile(keyPath, Buffer.alloc(32, 7), { mode: 0o600 })
  await assert.rejects(start(env(), () => undefined), /cannot be decrypted/)
  await writeFile(keyPath, key, { mode: 0o644 })
  await up()
  assert.equal((await stat(keyPath)).mode & 0o777, 0o600, 'permissions put back')
})

test('need offers the per-project command only inside a project, quoted for the shell', async () => {
  await up()
  const outside = io()
  await cli(['need', 'A_KEY'], outside)
  assert.equal((outside.stderr().match(/ssh -t/g) ?? []).length, 1)
  const dir = await repo("it's here")
  const inside = io({ cwd: dir })
  await cli(['need', 'A_KEY'], inside)
  assert.equal((inside.stderr().match(/ssh -t/g) ?? []).length, 2)
  // What the person would paste: the remote shell must get the path back intact.
  const quoted = inside.stderr().match(/or ssh -t test-host (.+) \(for /)?.[1] ?? ''
  const remote = execFileSync('sh', ['-c', `printf %s ${quoted}`], { encoding: 'utf8' })
  const words = execFileSync('sh', ['-c', `for w in ${remote}; do printf '%s\\n' "$w"; done`], { encoding: 'utf8' })
  assert.ok(words.trimEnd().split('\n').includes(dir), `path survives quoting: ${words}`)
})

test('set checks the name and that purserd is there before asking for the value', async () => {
  let asked = false
  const call = { ...io({ tty: true }), readSecret: async () => ((asked = true), TOKEN) }
  assert.equal(await cli(['set', 'LD_PRELOAD'], call), 64)
  assert.ok(!asked)
  assert.equal(await cli(['set', 'STRIPE_KEY'], call), 69, 'nothing listening yet')
  assert.ok(!asked)
  await up()
  assert.equal(await cli(['set', 'stripe-key'], call), 0)
  assert.ok(asked)
  assert.match(call.stdout(), /Stored STRIPE_KEY/)
  const gone = io()
  await cli(['unset', 'stripe-key'], gone)
  assert.equal(gone.stdout(), 'Removed STRIPE_KEY.\n')
  assert.equal(await cli(['unset', 'X_KEY', '--stdin'], io()), 64)
})

test('set refuses a desktop Purser, which stores from its panel', async () => {
  const sock = join(home, 'desktop.sock')
  const desktop = createServer((socket) => socket.end(`${JSON.stringify({ ok: true, secrets: [], waiting: [] })}\n`))
  await new Promise<void>((resolve) => desktop.listen(sock, resolve))
  try {
    let asked = false
    const call = { ...io({ tty: true }), env: { ...env(), PURSER_SOCK: sock }, readSecret: async () => ((asked = true), TOKEN) }
    assert.equal(await cli(['set', 'STRIPE_KEY'], call), 69)
    assert.ok(!asked)
    assert.match(call.stderr(), /Purser panel/)
  } finally {
    // Not awaited: with the test's connection already gone, close() can wait on nothing forever.
    desktop.close()
  }
})

test('the hook answers fast when purserd hangs, and skips it for commands without $', async () => {
  const sock = join(home, 'hung.sock')
  const hung = createServer(() => undefined)
  await new Promise<void>((resolve) => hung.listen(sock, resolve))
  try {
    const hookFor = async (command: string) => {
      const call = { ...io({ stdin: JSON.stringify({ tool_name: 'Bash', tool_input: { command } }) }), env: { ...env(), PURSER_SOCK: sock } }
      const started = Date.now()
      assert.equal(await cli(['hook', 'claude'], call), 0)
      return { out: call.stdout(), ms: Date.now() - started }
    }
    const plain = await hookFor('npm test')
    assert.equal(plain.out, '')
    assert.ok(plain.ms < 100, `no socket for a command without $ (${plain.ms} ms)`)
    const withVar = await hookFor('echo $STRIPE_KEY')
    assert.equal(withVar.out, '')
    assert.ok(withVar.ms < 2000, `gave up on a silent purserd (${withVar.ms} ms)`)
  } finally {
    hung.close()
  }
})

test('the hook only knows the secrets of the project the agent is in', async () => {
  const a = await repo('client-a')
  const b = await repo('client-b')
  await up()
  await cli(['set', 'A_ONLY', '--stdin', '--project', a], io({ stdin: 'project-a-value-456' }))
  const hookIn = async (cwd: string) => {
    const call = io({ stdin: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'echo $A_ONLY' }, cwd }) })
    await cli(['hook', 'claude'], call)
    return call.stdout()
  }
  assert.match(await hookIn(a), /deny/)
  assert.equal(await hookIn(b), '')
})

test('the hidden prompt drops terminal escapes and a leading line break', () => {
  const typed = (chunks: string[]) => {
    const reader = createSecretReader()
    let state = null
    for (const chunk of chunks) {
      state = reader.feed(chunk)
      if (state) break
    }
    return { state, value: reader.value() }
  }
  assert.deepEqual(typed([`\u001b[200~${TOKEN}\u001b[201~`, '\r']), { state: 'done', value: TOKEN })
  assert.deepEqual(typed(['\n', TOKEN, '\n']), { state: 'done', value: TOKEN })
  assert.deepEqual(typed(['abc\u001b[D\u007fd', '\r']), { state: 'done', value: 'abd' })
  assert.deepEqual(typed(['wrong\u0015right', '\r']), { state: 'done', value: 'right' })
  assert.equal(typed(['abc\u0003']).state, 'cancelled')
})

test('the Claude settings helper adds and removes only its own entry', async () => {
  const path = join(home, 'settings.json')
  const before = {
    env: { SOME_TOKEN: 'kept' },
    hooks: {
      PreToolUse: [
        { matcher: 'Bash', hooks: [{ type: 'command', command: '/x/heavy-guard' }] },
        { matcher: '*', hooks: [{ type: 'command', command: 'orca-hook' }] }
      ],
      Stop: [{ hooks: [{ type: 'command', command: 'orca-hook' }] }]
    }
  }
  await writeFile(path, JSON.stringify(before), { mode: 0o644 })
  const helper = join(import.meta.dirname, '..', 'daemon', 'claude-hook-setup.mjs')
  const run = (action: string) => execFileSync(process.execPath, [helper, action, path, '/h/purser hook claude'], { encoding: 'utf8' })
  run('add')
  run('add')
  const added = JSON.parse(await readFile(path, 'utf8'))
  assert.equal(added.hooks.PreToolUse.length, 3, 'added once')
  assert.deepEqual(added.hooks.PreToolUse.slice(0, 2), before.hooks.PreToolUse)
  assert.deepEqual(added.hooks.Stop, before.hooks.Stop)
  assert.deepEqual(added.env, before.env)
  assert.equal((await stat(`${path}.before-purser`)).mode & 0o777, 0o600)
  // Someone merged it into the heavy-guard group: removing keeps heavy-guard.
  added.hooks.PreToolUse = [{ matcher: 'Bash', hooks: [...before.hooks.PreToolUse[0].hooks, added.hooks.PreToolUse[2].hooks[0]] }, before.hooks.PreToolUse[1]]
  await writeFile(path, JSON.stringify(added))
  run('remove')
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')).hooks.PreToolUse, before.hooks.PreToolUse)
})
