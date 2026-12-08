#!/usr/bin/env node
// The `purser` command: how an agent (or you) uses a stored secret without reading it.
// It talks to the Purser plugin running inside Orca over a local socket. Plain Node, no
// dependencies, so it runs wherever an agent's shell does.
import { spawn } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { connect } from 'node:net'
import { homedir } from 'node:os'
import { basename, join, resolve as resolvePath } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { fileURLToPath } from 'node:url'
import { goesThroughPurser, nameProblem, normalizeName, referencesName } from './names.mjs'
import { projectOf } from './project.mjs'

/** Values shorter than this are not searched for in output: too likely to match by chance. */
const MIN_REDACT_LENGTH = 6
/** Shorter than the two minutes most agents give one command, so the hint below gets out. */
const DEFAULT_WAIT_SECONDS = 90

/** How long the Claude Code hook waits for purserd before letting the call through. */
const HOOK_SOCKET_MS = 500

const EXIT = { usage: 64, unavailable: 69, pending: 75, declined: 77, missing: 78 }

const HELP = `purser: use a stored secret without reading it

  purser list                     Names of the stored secrets (never values)
  purser run -- <command...>      Run a command with the secrets available:
                                    {{NAME}} in an argument becomes the value
                                    $NAME is in the command's environment
                                  Values that show up in its output read [purser:NAME]
  purser need NAME [why...]       Ask the person to paste NAME in Orca, and wait for it

On a server running purserd (no Orca panel there), the person stores secrets themselves:
  purser set NAME [--project DIR] [--stdin]   Store NAME, typed hidden or read from stdin
  purser unset NAME [--project DIR]           Remove it
  purser pair                                 The code that connects your Orca's Purser panel
Without --project a secret serves every project on that server.

Examples
  purser run -- curl -H "Authorization: Bearer {{STRIPE_API_KEY}}" https://api.stripe.com/v1/balance
  purser run -- sh -c 'psql "$DATABASE_URL" -c "select 1"'     (single quotes: purser expands it)
  purser run --only NPM_TOKEN -- npm publish
  purser need STRIPE_API_KEY "to read the test account balance"

Never ask the person to paste a secret in the chat: run \`purser need\` instead.
Never print, echo, encode or write a secret to a file.`

/**
 * Hides secret values in text that arrives in pieces. A value can be cut across two pieces,
 * so the last few characters wait for the next piece before they go out.
 */
export function createRedactor(values) {
  const needles = []
  for (const [name, value] of Object.entries(values)) {
    if (typeof value !== 'string' || value.length < MIN_REDACT_LENGTH) continue
    const mark = `[purser:${name}]`
    const bytes = Buffer.from(value, 'utf8')
    for (const form of new Set([
      value,
      encodeURIComponent(value),
      bytes.toString('base64'),
      bytes.toString('base64').replace(/=+$/, ''),
      bytes.toString('base64url'),
      bytes.toString('hex')
    ])) {
      if (form.length >= MIN_REDACT_LENGTH) needles.push([form, mark])
    }
  }
  // Longest first, so a value that contains another is replaced whole.
  needles.sort((a, b) => b[0].length - a[0].length)
  const hold = needles.length ? needles[0][0].length - 1 : 0
  let pending = ''
  const scrub = (text) => {
    let out = text
    for (const [needle, mark] of needles) out = out.split(needle).join(mark)
    return out
  }
  return {
    /** Text safe to show now. */
    push(text) {
      pending = scrub(pending + text)
      const keep = Math.min(hold, pending.length)
      const out = pending.slice(0, pending.length - keep)
      pending = pending.slice(pending.length - keep)
      return out
    },
    /**
     * What can go out while the stream is quiet: everything except a tail that could still be
     * the start of a value. A value written in two slow pieces must not get out half shown.
     */
    settle() {
      let keep = Math.min(hold, pending.length)
      while (keep > 0 && !needles.some(([needle]) => needle.startsWith(pending.slice(pending.length - keep)))) keep -= 1
      const out = pending.slice(0, pending.length - keep)
      pending = pending.slice(pending.length - keep)
      return out
    },
    /** Whatever was held back. Call when the stream ends. */
    flush() {
      const out = scrub(pending)
      pending = ''
      return out
    }
  }
}

/** Replaces {{NAME}} in each argument; `missing` lists names that are not stored. */
export function substitute(args, values) {
  const missing = new Set()
  const out = args.map((arg) =>
    arg.replace(/\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g, (match, name) => {
      if (Object.hasOwn(values, name)) return values[name]
      missing.add(name)
      return match
    })
  )
  return { args: out, missing: [...missing] }
}

/** `run [--only A,B] -- cmd ...` */
export function parseRun(argv) {
  let only
  let index = 0
  for (; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--') {
      index += 1
      break
    }
    if (arg === '--only') {
      only = (argv[index + 1] ?? '').split(',').map((name) => name.trim()).filter(Boolean)
      index += 1
    } else if (arg.startsWith('--only=')) {
      only = arg.slice(7).split(',').map((name) => name.trim()).filter(Boolean)
    } else if (arg.startsWith('-')) {
      return { error: `unknown option ${arg}` }
    } else {
      break
    }
  }
  const command = argv.slice(index)
  if (!command.length) return { error: 'nothing to run. Usage: purser run -- <command...>' }
  if (only && !only.length) return { error: '--only needs names, such as --only NPM_TOKEN,GH_TOKEN' }
  return { only, command }
}

function socketPath(env) {
  return env.PURSER_SOCK || join(env.PURSER_HOME_DIR || homedir(), '.purser', 'purser.sock')
}

class Unreachable extends Error {}

/** One request, one answer. `onOpen` gets a function that hangs up. */
function ask(request, env, onOpen, timeoutMs) {
  return new Promise((resolve, reject) => {
    const socket = connect(socketPath(env))
    let buffer = ''
    let done = false
    socket.setEncoding('utf8')
    if (timeoutMs) {
      socket.setTimeout(timeoutMs, () => {
        done = true
        socket.destroy()
        reject(new Unreachable('slow'))
      })
    }
    socket.once('connect', () => {
      onOpen?.(() => socket.destroy())
      socket.write(`${JSON.stringify(request)}\n`)
    })
    socket.on('data', (chunk) => {
      buffer += chunk
    })
    socket.once('error', (error) => {
      done = true
      reject(new Unreachable(error.code === 'EPERM' || error.code === 'EACCES' ? 'blocked' : 'down'))
    })
    socket.once('close', () => {
      if (done) return
      try {
        const answer = JSON.parse(buffer)
        if (answer.ok) resolve(answer)
        else reject(new Error(answer.error || 'Purser refused the request'))
      } catch {
        reject(new Unreachable('hung-up'))
      }
    })
  })
}

function explainUnreachable(error) {
  if (error.message === 'blocked') {
    return 'purser: this command runs in a sandbox that blocks Purser\'s socket. Run it again outside the sandbox (ask for approval if your agent needs it).'
  }
  if (error.message === 'slow') return 'purser: Purser did not answer in time. Run the command again.'
  if (error.message === 'hung-up') return 'purser: Purser stopped answering (it restarted). Run the command again.'
  return 'purser: cannot reach Purser. On a desktop it runs inside Orca: open Orca and check that the Purser plugin is enabled. On a server it is the purserd service: systemctl --user status purserd. In a sandboxed command, run it again outside the sandbox.'
}

/** Who is asking, for the person reading the request in Orca. */
function describeCaller(env, cwd) {
  const agent = env.CLAUDECODE ? 'Claude Code' : Object.keys(env).some((key) => key.startsWith('CODEX_')) ? 'Codex' : 'An agent'
  const folder = basename(cwd)
  return folder ? `${agent} in ${folder}` : agent
}

async function list(io) {
  const { secrets, waiting } = await ask({ op: 'list', project: projectOf(io.cwd) }, io.env)
  if (!secrets.length) {
    io.out('No secrets stored. Ask for one with: purser need NAME "why you need it"\n')
  } else {
    for (const secret of secrets) {
      const notes = [secret.project ? `only in ${secret.project}` : '', secret.short ? 'too short to hide in output' : ''].filter(Boolean)
      io.out(`${secret.name}${notes.length ? `  (${notes.join('; ')})` : ''}\n`)
    }
    io.out('\nUse one with: purser run -- <command with {{NAME}} or $NAME>\n')
  }
  if (waiting.length) io.out(`Waiting for the person to paste: ${waiting.join(', ')}\n`)
  return 0
}

async function need(argv, io) {
  const [name, ...why] = argv
  if (!name || name.startsWith('-')) {
    io.err('purser: which secret? Usage: purser need NAME [why you need it]\n')
    return EXIT.usage
  }
  let hangUp = () => undefined
  const seconds = Number(io.env.PURSER_WAIT_SECONDS) > 0 ? Number(io.env.PURSER_WAIT_SECONDS) : DEFAULT_WAIT_SECONDS
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    hangUp()
  }, seconds * 1000)
  try {
    const answer = await ask(
      { op: 'need', name, reason: why.join(' '), from: describeCaller(io.env, io.cwd), project: projectOf(io.cwd) },
      io.env,
      (close) => {
        hangUp = close
      }
    )
    const label = name.toUpperCase()
    if (answer.status === 'pending') {
      io.err(`${answer.hint || `purser: ${label} is not stored yet.`}\n`)
      return EXIT.pending
    }
    if (answer.status === 'available') io.out(`${label} is already stored. Use it with: purser run -- <command with {{${label}}}>\n`)
    else if (answer.status === 'provided') io.out(`${label} was just stored. Use it with: purser run -- <command with {{${label}}}>\n`)
    else {
      io.err(`purser: the person declined to provide ${label}. Do not ask again; tell them what you could not do.\n`)
      return EXIT.declined
    }
    return 0
  } catch (error) {
    if (timedOut) {
      io.err(
        `purser: still waiting for the person to paste ${name.toUpperCase()} in Orca's Purser panel. ` +
          'The request stays open there. Tell them, then run the same command again to keep waiting.\n'
      )
      return EXIT.pending
    }
    throw error
  } finally {
    clearTimeout(timer)
  }
}

async function run(argv, io) {
  const parsed = parseRun(argv)
  if (parsed.error) {
    io.err(`purser: ${parsed.error}\n`)
    return EXIT.usage
  }
  const { values, missing } = await ask({ op: 'env', names: parsed.only, project: projectOf(io.cwd) }, io.env)
  const substituted = substitute(parsed.command, values)
  const absent = [...new Set([...missing, ...substituted.missing])]
  if (absent.length) {
    io.err(
      `purser: not stored: ${absent.join(', ')}. Ask the person for it with: purser need ${absent[0]} "why you need it"\n`
    )
    return EXIT.missing
  }
  const [command, ...args] = substituted.args
  // For messages: the program as written, before {{NAME}} was filled in.
  const shown = parsed.command[0]
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      env: { ...io.env, ...values },
      cwd: io.cwd,
      stdio: ['inherit', 'pipe', 'pipe']
    })
    const pipe = (stream, write) => {
      const redactor = createRedactor(values)
      const decoder = new StringDecoder('utf8')
      let quiet
      stream.on('data', (chunk) => {
        clearTimeout(quiet)
        write(redactor.push(decoder.write(chunk)))
        // A prompt with no newline should not sit unseen while the tail is held back.
        quiet = setTimeout(() => write(redactor.settle()), 150)
      })
      return new Promise((done) =>
        stream.on('close', () => {
          clearTimeout(quiet)
          write(redactor.push(decoder.end()) + redactor.flush())
          done()
        })
      )
    }
    const drained = Promise.all([pipe(child.stdout, io.out), pipe(child.stderr, io.err)])
    const forward = (signal) => () => child.kill(signal)
    const handlers = { SIGINT: forward('SIGINT'), SIGTERM: forward('SIGTERM'), SIGHUP: forward('SIGHUP') }
    for (const [signal, handler] of Object.entries(handlers)) process.on(signal, handler)
    const finish = async (code) => {
      await drained
      for (const [signal, handler] of Object.entries(handlers)) process.off(signal, handler)
      resolve(code)
    }
    child.once('error', (error) => {
      io.err(`purser: could not run ${shown}: ${error.code === 'ENOENT' ? 'command not found' : error.message}\n`)
      void finish(127)
    })
    child.once('exit', (code, signal) => void finish(code ?? (signal ? 128 + (process.constants?.signals?.[signal] ?? 1) : 1)))
  })
}

/** `NAME [--project DIR] [--stdin]` for set and unset. */
export function parseSet(argv) {
  let name
  let projectDir
  let stdin = false
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--stdin') stdin = true
    else if (arg === '--project') {
      projectDir = argv[index + 1]
      index += 1
      if (!projectDir) return { error: '--project needs a folder' }
    } else if (arg.startsWith('--project=')) projectDir = arg.slice(10)
    else if (arg.startsWith('-')) return { error: `unknown option ${arg}` }
    else if (!name) name = arg
    else return { error: `unexpected ${arg}` }
  }
  if (!name) return { error: 'which secret? Usage: purser set NAME [--project DIR] [--stdin]' }
  return { name, projectDir, stdin }
}

/** The name as the server will store it, or why it cannot be one. */
function storedName(raw) {
  const name = normalizeName(raw)
  const problem = nameProblem(name)
  return problem ? { error: problem } : { name }
}

function projectFor(projectDir, io) {
  if (projectDir === undefined) return { project: null }
  const project = projectOf(resolvePath(io.cwd, projectDir))
  return project ? { project } : { error: `${projectDir} is not inside a Git repository` }
}

async function set(argv, io) {
  const parsed = parseSet(argv)
  if (parsed.error) {
    io.err(`purser: ${parsed.error}\n`)
    return EXIT.usage
  }
  const checked = storedName(parsed.name)
  const { project, error } = checked.error ? { error: checked.error } : projectFor(parsed.projectDir, io)
  if (error) {
    io.err(`purser: ${error}\n`)
    return EXIT.usage
  }
  // Typed by a person at a terminal; piped only when they say so (from a password manager).
  if (!parsed.stdin && !io.isTTY) {
    io.err('purser: set reads the value from a terminal, hidden. Run it in your own terminal (ssh -t <host> purser set NAME), or pipe it in with --stdin.\n')
    return EXIT.usage
  }
  // Before asking for the value: is there a purserd to take it? The desktop plugin stores from its panel.
  const { server } = await ask({ op: 'list', project }, io.env)
  if (server !== 'purserd') {
    io.err('purser: set works with purserd on a server. On a desktop, store secrets in Orca\'s Purser panel.\n')
    return EXIT.unavailable
  }
  const value = parsed.stdin ? await io.readStdin() : await io.readSecret(`Value for ${checked.name} (hidden): `)
  if (!value || !value.trim()) {
    io.err('purser: empty value, nothing stored.\n')
    return EXIT.usage
  }
  const answer = await ask({ op: 'set', name: checked.name, value, project }, io.env)
  io.out(`Stored ${answer.stored} ${answer.project ? `for ${answer.project} only` : 'for every project here'}.\n`)
  return 0
}

async function unset(argv, io) {
  const parsed = parseSet(argv)
  if (parsed.error) {
    io.err(`purser: ${parsed.error.replace('purser set NAME [--project DIR] [--stdin]', 'purser unset NAME [--project DIR]')}\n`)
    return EXIT.usage
  }
  if (parsed.stdin) {
    io.err('purser: unset takes no value: purser unset NAME [--project DIR]\n')
    return EXIT.usage
  }
  const checked = storedName(parsed.name)
  const { project, error } = checked.error ? { error: checked.error } : projectFor(parsed.projectDir, io)
  if (error) {
    io.err(`purser: ${error}\n`)
    return EXIT.usage
  }
  const { removed } = await ask({ op: 'unset', name: checked.name, project }, io.env)
  io.out(removed ? `Removed ${checked.name}.\n` : `${checked.name} was not stored${project ? ` for ${project.name}` : ' for every project'}.\n`)
  return removed ? 0 : EXIT.missing
}

/**
 * A Claude Code PreToolUse hook (`purser hook claude`), for machines where Orca's own tool hook
 * does not reach. A shell command that reads a stored secret as $NAME outside `purser run` would
 * run with an empty variable: it is turned back with how to run it. Anything unexpected lets
 * the call through; this is a guide, not a gate.
 */
async function hook(argv, io) {
  if (argv[0] !== 'claude') {
    io.err('purser: usage: purser hook claude (as a Claude Code PreToolUse hook)\n')
    return EXIT.usage
  }
  let input
  try {
    input = JSON.parse(await io.readStdin())
  } catch {
    return 0
  }
  if (input?.tool_name !== 'Bash') return 0
  const command = input.tool_input?.command
  // Every reference this hook looks for has a $: most commands end here, without git or the socket.
  if (typeof command !== 'string' || !command.includes('$') || goesThroughPurser(command)) return 0
  const cwd = typeof input.cwd === 'string' && input.cwd ? input.cwd : io.cwd
  let secrets
  try {
    // Short: every Bash call in every session waits on this answer.
    ;({ secrets } = await ask({ op: 'list', project: projectOf(cwd) }, io.env, undefined, HOOK_SOCKET_MS))
  } catch {
    return 0
  }
  const name = secrets.map((secret) => secret.name).find((entry) => referencesName(command, entry))
  if (!name) return 0
  const reason =
    `$${name} is kept in Purser and is not in this shell's environment. ` +
    `Run the command through Purser, writing the secret as {{${name}}}: ` +
    `purser run -- curl -H "Authorization: Bearer {{${name}}}" https://api.example.com ` +
    `(or keep $${name} and single-quote the script: purser run -- sh -c '...$${name}...'). Never print the value.`
  io.out(`${JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } })}\n`)
  return 0
}

/** Prints the code that connects the Purser panel on the person's computer to this purserd. */
async function pair(io) {
  // The desktop plugin does not know `pair`: there the panel is already on this machine.
  const { code, trusted } = await ask({ op: 'pair' }, io.env).catch((error) => {
    if (error instanceof Unreachable) throw error
    return {}
  })
  if (trusted) {
    io.out(`Nothing to pair: the Purser panel in Orca finds this server on its own, for ${trusted}'s devices on Tailscale.\n`)
    return 0
  }
  if (!code) {
    io.err('purser: nothing to pair. On a server, purserd must listen for panels: sh daemon/install.sh <host> --listen <private-ip>:<port>\n')
    return EXIT.unavailable
  }
  io.out(`${code}\n`)
  return 0
}

/** Runs one command line and resolves with its exit code. `io` is swapped out in tests. */
export async function main(argv, io) {
  const [verb, ...rest] = argv
  try {
    if (!verb || verb === 'help' || verb === '--help' || verb === '-h') {
      io.out(`${HELP}\n`)
      return 0
    }
    if (verb === 'list' || verb === 'ls') return await list(io)
    if (verb === 'need' || verb === 'ask') return await need(rest, io)
    if (verb === 'run') return await run(rest, io)
    if (verb === 'set') return await set(rest, io)
    if (verb === 'unset') return await unset(rest, io)
    if (verb === 'hook') return await hook(rest, io)
    if (verb === 'pair') return await pair(io)
    io.err(`purser: unknown command "${verb}". Run purser help.\n`)
    return EXIT.usage
  } catch (error) {
    if (error instanceof Unreachable) {
      io.err(`${explainUnreachable(error)}\n`)
      return EXIT.unavailable
    }
    io.err(`purser: ${error.message}\n`)
    return 1
  }
}

async function readStdin() {
  const chunks = []
  for await (const chunk of process.stdin) chunks.push(chunk)
  return Buffer.concat(chunks).toString('utf8')
}

/**
 * What a person types or pastes at a hidden prompt, one chunk at a time. Terminal escape
 * sequences (arrow keys, bracketed-paste markers) are dropped instead of ending up in the value,
 * a line break before anything was typed is skipped (a pasted line often brings one), and
 * Ctrl-U starts over. `feed` returns 'done', 'cancelled' or null while it needs more.
 */
export function createSecretReader() {
  let value = ''
  let escape = ''
  return {
    feed(chunk) {
      for (const char of chunk) {
        if (escape) {
          escape += char
          // ESC [ params final-byte, or ESC plus one character.
          if ((escape.length === 2 && char !== '[') || (escape.length > 2 && char >= '@' && char <= '~')) escape = ''
          continue
        }
        if (char === '\u001b') escape = char
        else if (char === '\r' || char === '\n') {
          if (value) return 'done'
        } else if (char === '\u0004') return 'done'
        else if (char === '\u0003') return 'cancelled'
        else if (char === '\u0015') value = ''
        else if (char === '\u007f' || char === '\b') value = value.slice(0, -1)
        else if (char >= ' ') value += char
      }
      return null
    },
    value: () => value
  }
}

/** Reads one line from the terminal without showing it. */
function readSecret(prompt) {
  return new Promise((resolve, reject) => {
    const input = process.stdin
    const reader = createSecretReader()
    process.stderr.write(prompt)
    input.setRawMode(true)
    input.setEncoding('utf8')
    input.resume()
    const finish = (error) => {
      // The terminal may already be gone (the connection dropped): nothing left to restore.
      try {
        input.setRawMode(false)
      } catch {}
      input.pause()
      input.off('data', onData)
      input.off('end', onEnd)
      process.stderr.write('\n')
      if (error) reject(error)
      else resolve(reader.value())
    }
    const onData = (chunk) => {
      const state = reader.feed(chunk)
      if (state === 'done') finish()
      else if (state === 'cancelled') finish(new Error('cancelled, nothing stored'))
    }
    // The connection went away mid-prompt: store nothing.
    const onEnd = () => finish(new Error('the terminal closed, nothing stored'))
    input.on('data', onData)
    input.once('end', onEnd)
  })
}

const invoked = process.argv[1] ? realpathSync(process.argv[1]) : ''
if (invoked === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2), {
    env: process.env,
    cwd: process.cwd(),
    out: (text) => text && process.stdout.write(text),
    err: (text) => text && process.stderr.write(text),
    isTTY: Boolean(process.stdin.isTTY),
    readStdin,
    readSecret
  }).then((code) => {
    process.exitCode = code
  })
}
