import { StreamConnection } from './routes'

/**
 * A small GET over the one proxy route (or direct, when the proxy is off): what
 * fetching a .torrent/.nzb file a link points at needs, so it takes the same
 * route as the download it starts instead of leaking direct with TUN off.
 * Redirects are followed; a Cookie header is dropped when the origin changes,
 * as fetch does.
 */
export async function fetchViaRoute(
  url: string,
  headers: Record<string, string>,
  timeoutMs: number
): Promise<{ status: number; body: AsyncIterable<Buffer>; destroy: () => void }> {
  // Loaded lazily: settings pulls in Electron, and the pure parsers that import
  // this module (NZB/torrent metadata) are unit-tested outside Electron.
  const { loadSettings } = await import('../settings')
  const proxy = (await loadSettings()).proxy
  if (!proxy?.enabled) {
    const response = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) })
    return {
      status: response.status,
      body: (response.body ?? []) as AsyncIterable<Buffer>,
      destroy: () => void response.body?.cancel().catch(() => {})
    }
  }
  const connection = new StreamConnection(() => undefined, {
    timeoutMs,
    proxy: () => proxy
  })
  let current = new URL(url)
  let sent = { ...headers }
  for (let redirect = 0; redirect <= 5; redirect += 1) {
    const { res } = await connection.request(current, sent, AbortSignal.timeout(timeoutMs))
    const status = res.statusCode ?? 0
    const location = res.headers.location
    if (status >= 300 && status < 400 && typeof location === 'string') {
      res.destroy()
      const next = new URL(location, current)
      if (next.origin !== current.origin) {
        sent = { ...sent }
        delete sent.Cookie
        delete sent.cookie
      }
      current = next
      continue
    }
    return {
      status,
      body: res as AsyncIterable<Buffer>,
      destroy: () => {
        res.destroy()
        connection.close()
      }
    }
  }
  connection.close()
  throw new Error('Too many redirects')
}
