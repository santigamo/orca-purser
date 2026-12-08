// The panel's line to purserd on a server (daemon/remote.mjs): the person's computer connects to
// the server's private address, never the other way. It hears what is stored there (names only)
// and what agents ask for, and sends what the person pastes. Nothing it receives or sends is kept
// on this computer, except the server's address and token.
import { request as httpRequest, type ClientRequest, type IncomingMessage } from 'node:http'
import type { Project, RemoteAsk, RemoteSecret, RemoteStatus } from './protocol'

/** `discovered`: found through a server paired in Orca, trusted by Tailscale identity, no token. */
export type RemoteConfig = { id: string; name: string; url: string; discovered?: boolean }
export type RemoteSnapshot = { host: string; secrets: RemoteSecret[]; asks: RemoteAsk[] }

const CODE = /^purserd\+http:\/\/((\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})):(\d{1,5})#([0-9a-f]{64})$/

/**
 * Plain HTTP is only fine inside a private network: Tailscale (100.64.0.0/10), a LAN, or this
 * computer. A public address is refused, so a typo cannot send the token across the internet.
 */
export function privateAddress([a, b]: number[]): boolean {
  return a === 127 || a === 10 || (a === 100 && b >= 64 && b <= 127) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
}

/** `purserd+http://<ip>:<port>#<token>`, as `purser pair` prints it. */
export function parseConnectionCode(raw: string): { url: string; token: string } | null {
  const match = CODE.exec(raw.trim())
  if (!match) return null
  const octets = match.slice(2, 6).map(Number)
  const port = Number(match[6])
  if (octets.some((octet) => octet > 255) || port < 1 || port > 65535 || !privateAddress(octets)) return null
  return { url: `http://${match[1]}:${port}`, token: match[7] }
}

const RETRY_MS = [2_000, 4_000, 8_000, 15_000, 30_000]
const UNAUTHORIZED_RETRY_MS = 60_000
/** Longer than purserd's 25 s heartbeat: silence past it means the line is dead. */
const SILENCE_MS = 60_000
const CALL_TIMEOUT_MS = 15_000

function project(raw: unknown): Project | null {
  if (!raw || typeof raw !== 'object') return null
  const { key, name } = raw as Record<string, unknown>
  return typeof key === 'string' && typeof name === 'string' ? { key, name } : null
}

/** Only the fields the panel shows, checked: the server is trusted less than this computer. */
export function cleanSnapshot(raw: unknown): RemoteSnapshot {
  const body = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const text = (value: unknown, max: number): string => (typeof value === 'string' ? value.slice(0, max) : '')
  const secrets = (Array.isArray(body.secrets) ? body.secrets : []).slice(0, 500).flatMap((row: Record<string, unknown>) =>
    row && typeof row.name === 'string'
      ? [{ name: text(row.name, 64), project: project(row.project), short: row.short === true, updatedAt: Number(row.updatedAt) || 0 }]
      : []
  )
  const asks = (Array.isArray(body.asks) ? body.asks : []).slice(0, 50).flatMap((row: Record<string, unknown>) =>
    row && typeof row.id === 'string' && typeof row.name === 'string'
      ? [{ id: text(row.id, 64), name: text(row.name, 64), reason: text(row.reason, 300), from: text(row.from, 80), project: project(row.project), at: Number(row.at) || 0 }]
      : []
  )
  return { host: text(body.host, 120), secrets, asks }
}

export class RemoteLink {
  status: RemoteStatus = 'connecting'
  problem: string | null = null
  snapshot: RemoteSnapshot | null = null
  private stream: IncomingMessage | null = null
  /** The connection being opened, so a stop can cancel it. */
  private pending: ClientRequest | null = null
  private retry: ReturnType<typeof setTimeout> | undefined
  private silence: ReturnType<typeof setTimeout> | undefined
  private attempt = 0
  private stopped = false

  constructor(
    readonly config: RemoteConfig,
    /** null when the server trusts this computer by its Tailscale identity. */
    private readonly token: string | null,
    private readonly onChange: (link: RemoteLink) => void
  ) {}

  /** X-Purser marks a real panel: purserd refuses requests without it (browsers cannot add it). */
  private auth(): Record<string, string> {
    return { 'x-purser': '1', ...(this.token ? { authorization: `Bearer ${this.token}` } : {}) }
  }

  start(): void {
    this.stopped = false
    this.connect()
  }

  stop(): void {
    this.stopped = true
    clearTimeout(this.retry)
    clearTimeout(this.silence)
    this.pending?.destroy()
    this.pending = null
    this.stream?.destroy()
    this.stream = null
  }

  private set(status: RemoteStatus, problem: string | null): void {
    if (this.status === status && this.problem === problem) return
    this.status = status
    this.problem = problem
    this.onChange(this)
  }

  private again(delay: number): void {
    if (this.stopped) return
    clearTimeout(this.retry)
    this.retry = setTimeout(() => this.connect(), delay)
  }

  private dropped(problem: string): void {
    clearTimeout(this.silence)
    this.pending?.destroy()
    this.pending = null
    this.stream?.destroy()
    this.stream = null
    if (this.stopped) return
    this.set('offline', problem)
    this.again(RETRY_MS[Math.min(this.attempt, RETRY_MS.length - 1)])
    this.attempt += 1
  }

  private heard(): void {
    clearTimeout(this.silence)
    this.silence = setTimeout(() => this.dropped('no answer from the server'), SILENCE_MS)
  }

  private connect(): void {
    if (this.stopped) return
    const req = httpRequest(`${this.config.url}/events`, {
      headers: { ...this.auth(), accept: 'text/event-stream' },
      timeout: CALL_TIMEOUT_MS
    })
    this.pending = req
    req.on('timeout', () => req.destroy(new Error('the server did not answer')))
    req.on('error', (error) => {
      if (!this.stopped) this.dropped(error.message)
    })
    req.on('response', (response) => {
      // Stopped while connecting: hang up, or the server would think a panel is listening.
      if (this.stopped) {
        response.destroy()
        return
      }
      this.pending = null
      req.setTimeout(0)
      if (response.statusCode === 401 || response.statusCode === 403) {
        response.resume()
        this.set(
          'unauthorized',
          response.statusCode === 403
            ? `purserd on ${this.config.name} does not trust this computer: it takes only the Tailscale login it was installed for.`
            : 'The server refused the token. Pair again with purser pair.'
        )
        this.again(UNAUTHORIZED_RETRY_MS)
        return
      }
      if (response.statusCode !== 200) {
        response.resume()
        this.dropped(`the server answered ${response.statusCode}`)
        return
      }
      this.stream = response
      this.attempt = 0
      this.heard()
      response.setEncoding('utf8')
      let buffer = ''
      response.on('data', (chunk: string) => {
        this.heard()
        buffer += chunk
        if (buffer.length > 4 * 1024 * 1024) return this.dropped('the server sent too much')
        let end: number
        while ((end = buffer.indexOf('\n\n')) !== -1) {
          const message = buffer.slice(0, end)
          buffer = buffer.slice(end + 2)
          const event = /^event: (.*)$/m.exec(message)?.[1]
          const data = message
            .split('\n')
            .filter((line) => line.startsWith('data: '))
            .map((line) => line.slice(6))
            .join('\n')
          if (event !== 'state' || !data) continue
          try {
            this.snapshot = cleanSnapshot(JSON.parse(data))
          } catch {
            continue
          }
          this.status = 'connected'
          this.problem = null
          this.onChange(this)
        }
      })
      response.on('end', () => this.dropped('the server closed the connection'))
      response.on('error', (error) => this.dropped(error.message))
    })
    req.end()
  }

  /** One control request (`/set`, `/unset`, `/decline`); resolves with the server's new state. */
  call(path: '/set' | '/unset' | '/decline', body: Record<string, unknown>): Promise<RemoteSnapshot> {
    const payload = JSON.stringify(body)
    return new Promise((resolve, reject) => {
      const req = httpRequest(`${this.config.url}${path}`, {
        method: 'POST',
        headers: { ...this.auth(), 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) },
        timeout: CALL_TIMEOUT_MS
      })
      req.on('timeout', () => req.destroy(new Error(`${this.config.name} did not answer`)))
      req.on('error', (error) => reject(new Error(`${this.config.name}: ${error.message}`)))
      req.on('response', (response) => {
        let text = ''
        response.setEncoding('utf8')
        response.on('data', (chunk: string) => {
          if (text.length < 1024 * 1024) text += chunk
        })
        response.on('end', () => {
          let parsed: unknown
          try {
            parsed = JSON.parse(text)
          } catch {
            parsed = null
          }
          if (response.statusCode !== 200) {
            const error = (parsed as { error?: unknown } | null)?.error
            reject(new Error(`${this.config.name}: ${typeof error === 'string' ? error : `answered ${response.statusCode}`}`))
            return
          }
          this.snapshot = cleanSnapshot(parsed)
          resolve(this.snapshot)
        })
      })
      req.end(payload)
    })
  }
}
