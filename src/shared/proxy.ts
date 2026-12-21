import type { ProxyConfig } from './types'

/** The one route every download takes (babak.9): Plexo's own proxy, v2rayN's local
 * inbound by default, so only Plexo is tunneled while the rest of the computer —
 * Iranian sites included — stays direct with TUN off and no system proxy. */
export const DEFAULT_PROXY: ProxyConfig = {
  enabled: true,
  type: 'socks5',
  host: '127.0.0.1',
  port: 10808
}

export type DownloadRouteKind = 'http' | 'telegram' | 'nzb' | 'torrent'

/** Whether starting this kind of download needs a network left on. With the proxy
 * route on, Telegram/HTTP/NZB need no network selection at all — the proxy is the
 * route, and a present network is only the label/limits carrier (babak.11: all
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
