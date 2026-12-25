import type { ProxyConfig } from './types'

/** The one route every download takes (an earlier build): off by default; when the user turns it on, Telegram, HTTP and NZB
 * downloads take this one route while other applications keep their own routing. */
export const DEFAULT_PROXY: ProxyConfig = {
  enabled: false,
  type: 'socks5',
  host: '127.0.0.1',
  port: 1080
}

export type DownloadRouteKind = 'http' | 'telegram' | 'nzb' | 'torrent'

/** Whether starting this kind of download needs a network left on. With the proxy
 * route on, Telegram/HTTP/NZB need no network selection at all — the proxy is the
 * route, and a present network is only the label/limits carrier (an earlier build: all
 * networks off in Settings must not block them). Torrents are never proxied, and
 * with the proxy off everything goes direct, so those still need a network on. */
export function needsEnabledNetwork(
  kind: DownloadRouteKind,
  proxy: Pick<ProxyConfig, 'enabled'> | undefined
): boolean {
  return kind === 'torrent' || !proxy?.enabled
}

type Endpoint = Pick<ProxyConfig, 'type' | 'host' | 'port' | 'username'>

/** A host as typed, compared: an IPv6 address with or without its brackets, any case. */
function comparableHost(host: string): string {
  return host
    .trim()
    .replace(/^\[|\]$/g, '')
    .toLowerCase()
}

/** Whether a saved proxy password may go to `next`: only to the proxy and account it was saved
 * for, as with the news server's (see UsenetServerDialog's keepsPassword). A changed type, host,
 * port or username has to have it typed again. */
export function sameProxyEndpoint(saved: Endpoint, next: Endpoint): boolean {
  return (
    saved.type === next.type &&
    comparableHost(saved.host) === comparableHost(next.host) &&
    saved.port === next.port &&
    (saved.username?.trim() || undefined) === (next.username?.trim() || undefined)
  )
}
