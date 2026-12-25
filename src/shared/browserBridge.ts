import type { BrowserContext } from './types'

// The extension imports this file too, so FinchFetch and the extension can't drift apart.

/** FinchFetch listens on the first that's free and the extension tries them all, so a port another app
 * holds needs no setting. */
export const BRIDGE_PORTS = [19388, 19389, 19390] as const
/** Raised when an older extension or FinchFetch couldn't follow a change to /ping or /add. */
export const BRIDGE_API = 1
/** The extension waits a little longer than this, and FinchFetch adds nothing once it has given up,
 * so a download never ends up in both. */
export const BRIDGE_DEADLINE_MS = 8000

export interface BridgePing {
  app: 'finchfetch'
  version: string
  api: number
}

/** 200 with a BridgeHandoff: FinchFetch will take it. 422: the browser keeps it. Never held past the
 * deadline: Chrome stops an extension's service worker when a fetch takes over 30 s. */
export interface BridgeAddRequest {
  url: string
  browser?: BrowserContext
  pageUrl?: string
  minBytes?: number
  /** The name the browser picked: only it saw a link's download attribute. */
  fileName?: string
}

/** FinchFetch shows the download only once POST /confirm brings this back: the extension confirms
 * after the browser's copy is really gone, since it can finish before it's cancelled. Unconfirmed,
 * it expires and FinchFetch shows nothing, so a download never ends up in both. */
export interface BridgeHandoff {
  token: string
}
