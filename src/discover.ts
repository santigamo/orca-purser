// Servers already paired in Orca that also run purserd: the panel shows them without any pairing
// of its own. Orca knows each paired server's name and address; purserd listens on the same
// private address, on its own port, and decides who it answers by Tailscale identity.
import { request as httpRequest } from 'node:http'
import type { Run } from './open-panel'

/** Where purserd listens for panels, unless PURSER_REMOTE_PORT says otherwise. */
export const PURSER_PORT = 7461

export type PairedServer = { envId: string; name: string; ip: string }

/**
 * Orca's paired servers on a Tailscale address (100.64.0.0/10), from `orca environment list`.
 * Only Tailscale: there purserd can tell who connects. A LAN address could be anything after a
 * change of network; such a server is paired with a code instead. null when Orca did not answer.
 */
export async function pairedServers(run: Run, { allowLoopback = false } = {}): Promise<PairedServer[] | null> {
  const { ok, result } = await run(['environment', 'list'])
  if (!ok) return null
  const rows = ((result as { environments?: unknown[] })?.environments ?? []) as {
    id?: unknown
    name?: unknown
    endpoints?: { endpoint?: unknown }[]
  }[]
  const found: PairedServer[] = []
  for (const row of rows) {
    if (typeof row.id !== 'string' || typeof row.name !== 'string') continue
    for (const endpoint of row.endpoints ?? []) {
      const match = /^wss?:\/\/((\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})):\d+/.exec(String(endpoint.endpoint ?? ''))
      if (!match) continue
      const octets = match.slice(2, 6).map(Number)
      // Loopback endpoints are SSH tunnels to somewhere else: nothing of ours listens there.
      const tailscale = octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127
      if (octets.some((octet) => octet > 255) || !(tailscale || (allowLoopback && octets[0] === 127))) continue
      found.push({ envId: row.id, name: row.name.slice(0, 60), ip: match[1] })
      break
    }
  }
  return found
}

/**
 * What answers at `url`: purserd that trusts this computer (`yes`), purserd that does not
 * (`refused`), purserd that wants a pairing token (`token`), or nothing of ours (`no`).
 */
export function probe(url: string, timeoutMs = 3_000): Promise<'yes' | 'refused' | 'token' | 'no'> {
  return new Promise((resolve) => {
    const req = httpRequest(`${url}/state`, { timeout: timeoutMs, headers: { 'x-purser': '1' } })
    req.on('timeout', () => req.destroy())
    req.on('error', () => resolve('no'))
    req.on('response', (response) => {
      response.resume()
      // Something else listening on that port is not ours, whatever it answers.
      if (response.headers['x-purser'] !== '1') return resolve('no')
      const status = response.statusCode ?? 0
      resolve(status === 200 ? 'yes' : status === 403 ? 'refused' : status === 401 ? 'token' : 'no')
    })
    req.end()
  })
}
