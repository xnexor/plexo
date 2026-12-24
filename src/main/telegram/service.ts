import { reportFailure } from '../reporting'
import { Api, TelegramClient } from 'telegram'
import { LAYER } from 'telegram/tl/AllTLObjects'
import { StringSession } from 'telegram/sessions'
import { sendCode, signInUserWithQrCode } from 'telegram/client/auth'
import { computeCheck } from 'telegram/Password'
import { FloodWaitError, FileMigrateError } from 'telegram/errors'
import { strippedPhotoToJpg } from 'telegram/Utils'
import { LogLevel } from 'telegram/extensions/Logger'
import type { MTProtoSender } from 'telegram/network'
import QRCode from 'qrcode'
import bigInt from 'big-integer'
import { app, safeStorage } from 'electron'
import { appendFile, readFile, rm, writeFile } from 'node:fs/promises'
import type { Socket } from 'node:net'
import { join } from 'node:path'
import { createProxyConnection } from '../network/proxyTunnel'
import { isPasswordNeededError } from './authErrors'
import {
  AuthDeadError,
  AuthTransientError,
  handleFileAuthError,
  isAuthLossCode,
  Mutex,
  probeResultOf,
  restoreRetryDelayMs,
  SingleFlight,
  type MainProbeResult
} from './lifecycle'
import { SenderPool, type SenderPoolEntry } from './senderPool'
import { DEFAULT_PROXY } from '../../shared/proxy'
import {
  DEFAULT_TELEGRAM_READER_COUNT,
  sanitizeTelegramReaderCount,
  type TelegramReaderCount
} from '../../shared/telegramReaders'
import type { TelegramFileSource } from '../download/telegramTransfer'
import { TelegramFileError } from '../download/telegramTransfer'
import type {
  ProxyConfig,
  TelegramAuthState,
  TelegramCredentials,
  TelegramMediaItem,
  TelegramMediaPage,
  TelegramMediaType
} from '../../shared/types'

/**
 * The user's Telegram session, its Saved Messages listing, and the file sources its downloads
 * fetch from. Signed in with the user's own api_id/api_hash (my.telegram.org) and a phone code
 * — a bot token can't read a user's Saved Messages — the session is used only ever against the
 * "me" peer: this module has no way to address any other chat.
 */

const STORE_PATH = (): string => join(app.getPath('userData'), 'telegram-auth.json')

/** Where a dead session's exact cause is appended, one line per loss — the code Telegram
 * actually sent, so a sign-out is diagnosed from evidence instead of guessed at. Codes and
 * DC ids only: never the session, credentials, phone or api hash. */
const AUTH_LOSS_LOG_PATH = (): string => join(app.getPath('userData'), 'telegram-auth-loss.log')

/** Listing page size, and the most messages one listing request may return. */
const LIST_PAGE = 50

/** File-DC sender connections live in one shared pool for the whole service
 * (senderPool.ts), capped at the reader count Settings chose — not one pool
 * per download minting fresh per-DC keys for every file. */

/** Plexo's own api credentials, replaced into release builds at build time (see
 * electron.vite.config.ts). When present, signing in needs only a phone or the QR — the api
 * form becomes an advanced fallback. */
const BUNDLED_CREDENTIALS: { apiId: number; apiHash: string } | undefined =
  typeof __PLEXO_TG_API_ID__ === 'number' &&
  __PLEXO_TG_API_ID__ > 0 &&
  typeof __PLEXO_TG_API_HASH__ === 'string' &&
  __PLEXO_TG_API_HASH__ !== ''
    ? { apiId: __PLEXO_TG_API_ID__, apiHash: __PLEXO_TG_API_HASH__ }
    : undefined

interface StoredAuth {
  /** Sealed (safeStorage) or plain JSON of TelegramCredentials. */
  credentials?: string
  /** Sealed (safeStorage) or plain GramJS session string. */
  session?: string
  /** The stored credentials are the user's own, not the bundled pair: they keep winning over
   * it until the fields are emptied or new keys are typed. */
  ownKeys?: boolean
}

/** A message's media as a download needs it: its location, and its byte size when Telegram
 * reports one (a photo's is only known once downloaded). */
interface LocatedMedia {
  location: Api.TypeInputFileLocation
  dcId: number
  /** null when the size is unknown (a photo). */
  size: number | null
  mediaType: TelegramMediaType
  fileName: string
  mimeType: string
  fileId: string
}

function seal(value: string): string | undefined {
  if (!safeStorage.isEncryptionAvailable()) return undefined
  // Linux without a keyring reports itself as available but stores basic_text — close to
  // plain text. A full-account session (or its api registration) isn't saved at all there,
  // the same call sealBrowser makes for cookies: keep it in memory only.
  if (process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text') {
    return undefined
  }
  try {
    return safeStorage.encryptString(value).toString('base64')
  } catch {
    return undefined
  }
}

function unseal(sealed: string): string | undefined {
  try {
    return safeStorage.decryptString(Buffer.from(sealed, 'base64'))
  } catch {
    return undefined
  }
}

async function loadStore(): Promise<StoredAuth> {
  try {
    const parsed = JSON.parse(await readFile(STORE_PATH(), 'utf-8')) as StoredAuth
    return typeof parsed === 'object' && parsed !== null ? parsed : {}
  } catch {
    return {}
  }
}

async function saveStore(update: StoredAuth): Promise<void> {
  // 0o600: the session is full account access — other local users read nothing.
  await writeFile(STORE_PATH(), JSON.stringify(update), { encoding: 'utf-8', mode: 0o600 })
}

/** The message's media as Telegram files name themselves: the file attribute's name when there
 * is one, or by kind and message id otherwise. */
function defaultName(mediaType: TelegramMediaType, messageId: number, mimeType: string): string {
  const extension =
    {
      photo: '.jpg',
      video: '.mp4',
      audio: '.mp3',
      voice: '.ogg',
      animation: '.mp4',
      sticker: '.webp',
      document: ''
    }[mediaType] ?? ''
  const idPart = mediaType === 'document' ? 'file' : mediaType
  return mimeType === '' && extension === ''
    ? `${idPart}_${messageId}`
    : `${idPart}_${messageId}${extension}`
}

/** The message's media, classified and named, as both the listing and the downloads use it. */
function describeMedia(
  messageId: number,
  media: Api.TypeMessageMedia
):
  | (Omit<TelegramMediaItem, 'messageId' | 'date' | 'thumbnail' | 'fileId'> & {
      fileId: string
      media: Api.TypeMessageMedia
    })
  | null {
  if (media instanceof Api.MessageMediaPhoto) {
    const photo = media.photo
    if (!(photo instanceof Api.Photo)) return null
    const size = photo.sizes
      .filter((entry): entry is Api.PhotoSize => entry instanceof Api.PhotoSize)
      .sort((a, b) => b.w * b.h - a.w * a.h)[0]
    return {
      type: 'photo',
      fileId: `photo:${photo.id.toString()}`,
      fileName: defaultName('photo', messageId, 'image/jpeg'),
      mimeType: 'image/jpeg',
      totalBytes: 0,
      width: size?.w,
      height: size?.h,
      media
    }
  }
  if (media instanceof Api.MessageMediaDocument) {
    const document = media.document
    if (!(document instanceof Api.Document)) return null
    let type: TelegramMediaType = 'document'
    let width: number | undefined
    let height: number | undefined
    let fileName = ''
    for (const attribute of document.attributes) {
      if (attribute instanceof Api.DocumentAttributeFilename) {
        fileName = attribute.fileName
      } else if (attribute instanceof Api.DocumentAttributeAnimated) {
        type = 'animation'
      } else if (attribute instanceof Api.DocumentAttributeSticker) {
        type = 'sticker'
      } else if (attribute instanceof Api.DocumentAttributeVideo) {
        type = 'video'
        width = attribute.w
        height = attribute.h
      } else if (attribute instanceof Api.DocumentAttributeAudio) {
        type = attribute.voice ? 'voice' : 'audio'
      }
    }
    return {
      type,
      fileId: `document:${document.id.toString()}`,
      fileName: fileName || defaultName(type, messageId, document.mimeType),
      mimeType: document.mimeType,
      totalBytes: Number(document.size),
      width,
      height,
      media
    }
  }
  // Web previews, contacts, maps and the rest aren't downloadable media.
  return null
}

/** The tiny inline thumbnail Telegram carries in the message itself — no download, decoded by
 * GramJS into a JPEG — as a data URL for the media browser. */
function thumbnailOf(media: Api.TypeMessageMedia): string | undefined {
  let stripped: Buffer | undefined
  if (media instanceof Api.MessageMediaPhoto) {
    const photo = media.photo
    if (photo instanceof Api.Photo) {
      stripped = photo.sizes.find(
        (entry): entry is Api.PhotoStrippedSize => entry instanceof Api.PhotoStrippedSize
      )?.bytes
    }
  } else if (media instanceof Api.MessageMediaDocument) {
    const document = media.document
    if (document instanceof Api.Document) {
      stripped = document.thumbs?.find(
        (entry): entry is Api.PhotoStrippedSize => entry instanceof Api.PhotoStrippedSize
      )?.bytes
    }
  }
  if (!stripped || stripped.length === 0) return undefined
  try {
    const jpeg = strippedPhotoToJpg(stripped)
    return jpeg ? `data:image/jpeg;base64,${jpeg.toString('base64')}` : undefined
  } catch {
    return undefined
  }
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Runs `promise` against `signal`: rejects as soon as the signal aborts, even though the
 * request underneath keeps going (its answer is then discarded). */
function raceSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  const aborted = (): TelegramFileError =>
    signal.reason?.name === 'TimeoutError'
      ? new TelegramFileError(
          'network',
          'The connection to Telegram timed out — it will be rebuilt and the download retried.'
        )
      : new TelegramFileError('other', 'Aborted')
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(aborted())
      void promise.catch(() => {})
      return
    }
    const onAbort = (): void => {
      signal.removeEventListener('abort', onAbort)
      reject(aborted())
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      }
    )
  })
}

/** The failures of a getFile request, as kinds the transfer acts on. */
function asFileError(error: unknown): TelegramFileError {
  if (error instanceof FloodWaitError) {
    return new TelegramFileError(
      'rate',
      `Telegram rate limit: wait ${error.seconds}s`,
      error.seconds,
      error
    )
  }
  const message = describeError(error)
  const code = (error as { errorMessage?: string } | null)?.errorMessage ?? message
  if (
    /AUTH_KEY_UNREGISTERED|AUTH_KEY_DUPLICATED|SESSION_REVOKED|USER_DEACTIVATED|SESSION_EXPIRED/.test(
      code
    )
  ) {
    return new TelegramFileError(
      'auth',
      'This Telegram session signed out. Sign in again.',
      undefined,
      error
    )
  }
  if (/LOCATION_INVALID|FILE_ID_INVALID|FILE_INVALID|ENTITY_EMPTY|MESSAGE_ID_INVALID/.test(code)) {
    return new TelegramFileError(
      'missing',
      "That message's media is gone from Saved Messages.",
      undefined,
      error
    )
  }
  if (
    /TIMEOUT|TIMEOUT_NOT_ENOUGHT| disconnect|NetSocket was closed|Connection closed|socket hang up|ECONNRESET|ECONNREFUSED|ECONNABORTED|ETIMEDOUT|EPIPE|EAI_AGAIN|ENOTFOUND/.test(
      code
    )
  ) {
    return new TelegramFileError('network', 'The connection to Telegram dropped.', undefined, error)
  }
  return new TelegramFileError('other', message, undefined, error)
}

/** Telegram rejected the login itself — a revoked, expired or killed session. Sign-in is
 * genuinely required again; the app's job is to say so cleanly and keep the api registration. */
const isAuthLossError = (error: unknown): boolean =>
  isAuthLossCode(
    (error as { errorMessage?: string; message?: string } | null)?.errorMessage ??
      describeError(error)
  )

/** The raw RPC code of an auth-loss error, for the log — the code token only, so nothing
 * else an error message might carry ever lands in the file. */
function authErrorCode(error: unknown): string {
  const raw =
    (error as { errorMessage?: string; message?: string } | null)?.errorMessage ??
    describeError(error)
  return raw.match(/[A-Z][A-Z0-9_]{2,}/)?.[0] ?? 'unknown'
}

/**
 * GramJS's PromisedNetSockets shape (connect/read/readExactly/readAll/write/close), but
 * the raw socket is tunnelled through an HTTP/HTTPS proxy (proxyTunnel.ts) — GramJS's own
 * proxy support covers SOCKS only, so SOCKS goes through GramJS itself and this class is
 * only for the HTTP family. No interface binding anywhere: the one proxy route is the
 * whole point (babak.9), so Telegram works with TUN off while the rest of the computer
 * stays direct.
 */
class ProxyPromisedSocket {
  private client: Socket | undefined
  private closed = true
  private stream = Buffer.alloc(0)
  private canRead: Promise<boolean> | undefined
  private resolveRead: ((value: boolean) => void) | undefined

  constructor(private readonly proxy: ProxyConfig) {}

  async connect(port: number, ip: string): Promise<this> {
    this.stream = Buffer.alloc(0)
    this.canRead = new Promise((resolve) => {
      this.resolveRead = resolve
    })
    const socket = (await createProxyConnection(
      undefined,
      ip,
      port,
      false,
      this.proxy,
      undefined,
      AbortSignal.timeout(15_000)
    )) as Socket
    this.client = socket
    this.closed = false
    socket.on('data', (message: Buffer) => {
      this.stream = Buffer.concat([this.stream, message])
      this.resolveRead?.(true)
    })
    socket.on('close', () => {
      this.closed = true
      this.resolveRead?.(false)
    })
    socket.on('error', () => {
      this.closed = true
      this.resolveRead?.(false)
    })
    return this
  }

  async read(number: number): Promise<Buffer> {
    if (this.closed) throw new Error('NetSocket was closed')
    await this.canRead
    if (this.closed && this.stream.length === 0) throw new Error('NetSocket was closed')
    const toReturn = this.stream.subarray(0, number)
    this.stream = this.stream.subarray(number)
    if (this.stream.length === 0) {
      this.canRead = new Promise((resolve) => {
        this.resolveRead = resolve
      })
    }
    return Buffer.from(toReturn)
  }

  async readExactly(number: number): Promise<Buffer> {
    let readData = Buffer.alloc(0)
    while (number > 0) {
      const thisTime = await this.read(number)
      readData = Buffer.concat([readData, thisTime])
      number -= thisTime.length
    }
    return readData
  }

  async readAll(): Promise<Buffer> {
    if (this.closed || !(await this.canRead)) throw new Error('NetSocket was closed')
    const toReturn = this.stream
    this.stream = Buffer.alloc(0)
    this.canRead = new Promise((resolve) => {
      this.resolveRead = resolve
    })
    return toReturn
  }

  write(data: Buffer): void {
    if (this.closed || !this.client) throw new Error('NetSocket was closed')
    this.client.write(data)
  }

  async close(): Promise<void> {
    this.closed = true
    this.resolveRead?.(false)
    this.client?.destroy()
    this.client?.unref()
  }

  toString(): string {
    return 'ProxyPromisedSocket'
  }
}

/** The proxy as GramJS wants it, for the SOCKS family it speaks itself; undefined when
 * the proxy is off or is HTTP(S) (that family goes through ProxyPromisedSocket). */
function gramjsProxy(proxy: ProxyConfig): unknown {
  if (!proxy.enabled || (proxy.type !== 'socks5' && proxy.type !== 'socks4')) return undefined
  return {
    ip: proxy.host,
    port: proxy.port,
    socksType: proxy.type === 'socks5' ? 5 : 4,
    username: proxy.username,
    password: proxy.password,
    timeout: 15
  }
}

/** The socket class for an HTTP(S) proxy, or undefined to leave GramJS its own. */
function proxySocketClass(proxy: ProxyConfig): unknown {
  if (!proxy.enabled || (proxy.type !== 'http' && proxy.type !== 'https')) return undefined
  return class extends ProxyPromisedSocket {
    constructor() {
      super(proxy)
    }
  }
}

/** A connection failure with the proxy on, said plainly: v2rayN not running is the
 * usual cause, and a bare ECONNREFUSED reads like Telegram is down. */
function proxyError(proxy: ProxyConfig, cause: unknown): Error {
  const message = describeError(cause)
  if (!proxy.enabled) return cause instanceof Error ? cause : new Error(message)
  if (/proxy/i.test(message) && message.includes(`${proxy.host}:${proxy.port}`)) {
    return cause instanceof Error ? cause : new Error(message)
  }
  return new Error(
    `Proxy ${proxy.type}://${proxy.host}:${proxy.port} unreachable — is v2rayN running? (${message})`,
    { cause }
  )
}

/** What the window's handlers and the download manager need of the Telegram service — one
 * interface, so the e2e double (fake.ts) can stand in for the real one. */
export interface TelegramServiceApi {
  /** Set by registerIpcHandlers: pushes state changes to the window. */
  onChange: ((state: TelegramAuthState) => void) | undefined
  authState(): TelegramAuthState
  /** The one proxy route, as Settings has it. A change rebuilds the main client. */
  setProxy(proxy: ProxyConfig | undefined): Promise<void>
  /** Connections per download, as Settings has it: the shared sender pool's cap. */
  setReaderCount(count: TelegramReaderCount): void
  restore(): Promise<void>
  startLogin(credentials: TelegramCredentials): Promise<void>
  startQrLogin(): Promise<void>
  submitCode(code: string): Promise<void>
  submitPassword(password: string): Promise<void>
  logout(): Promise<void>
  listMediaPage(offsetId?: number, limit?: number): Promise<TelegramMediaPage>
  mediaInfo(messageId: number): Promise<{
    fileName: string
    totalBytes: number
    mimeType: string
    mediaType: TelegramMediaType
    fileId: string
  }>
  fileSource(messageId: number): Promise<TelegramFileSource>
}

export class TelegramService implements TelegramServiceApi {
  /** The one route to Telegram: the global proxy, or direct when it's off. */
  private proxy: ProxyConfig = { ...DEFAULT_PROXY }
  private client?: TelegramClient
  private credentials?: TelegramCredentials
  private phoneCodeHash?: string
  /** The live QR sign-in, so switching to the phone flow or signing out can stop its polling. */
  private qrAbort?: AbortController
  /** Whether the credentials in play are the user's own, not the bundled pair — what
   * `hasOwnKeys` in the state says, and what keeps them winning over the bundle. */
  private usingOwnKeys = false
  private auth: TelegramAuthState = {
    signedIn: false,
    awaitingCode: false,
    awaitingPassword: false,
    bundled: BUNDLED_CREDENTIALS !== undefined
  }
  /** Serializes every client lifecycle change — ready/rebuild, open, proxy
   * change, sign-out — so concurrent readers can never build duplicate
   * clients holding the same auth key (the 2026-12-21 sign-out shape). */
  private readonly lifecycle = new Mutex()
  /** One sign-out at a time, however many readers report the loss together. */
  private readonly authLossFlight = new SingleFlight<void>()
  /** One main-connection probe (and pool rebuild) per file-DC auth incident,
   * keyed by DC so concurrent incidents on two DCs each rebuild their pool. */
  private readonly recoveryFlights = new Map<number, SingleFlight<MainProbeResult>>()
  /** One session restore at a time, however it was triggered (launch, the
   * dialog's Retry, the unreachable backoff timer). */
  private readonly restoreFlight = new SingleFlight<void>()
  private restoreTimer: ReturnType<typeof setTimeout> | undefined
  private restoreAttempts = 0
  /** Bumped when sign-in state is deliberately replaced (login, logout,
   * proven auth loss) so a restore already in flight cannot resurrect it. */
  private authEpoch = 0
  /** Serializes sender creation while a DC has no stored auth key yet, so
   * exactly one creation mints it and the rest reuse it (see createSender). */
  private readonly keyMintMutexes = new Map<number, Mutex>()
  /** Set once the stored session has been cleared, until the next sign-in:
   * late auth errors from the same incident must not log a second loss. */
  private sessionCleared = false
  /** The reader count Settings chose: the shared sender pool's cap. */
  private readerCount: TelegramReaderCount = DEFAULT_TELEGRAM_READER_COUNT
  /** Bumped per DC every time that DC's sender pool is dropped, so a reader
   * reporting an auth error from the old pool knows the rebuild already
   * happened — and a drop on one DC never invalidates another DC's readers. */
  private poolGenerations = new Map<number, number>()
  /** The proxy route the current client was built with, and whether a proxy
   * change arrived while signed out (a QR sign-in in flight) that the next
   * completed sign-in must rebuild for. */
  private clientProxy: string | undefined
  private proxyRebuildNeeded = false
  /** The one shared pool of file-DC senders, reused across downloads. */
  private readonly senderPool = new SenderPool<MTProtoSender>(
    () => this.readerCount,
    (event) => {
      if (event.type === 'created') this.counters.senderCreated += 1
      if (event.type === 'abandoned') this.counters.senderAbandoned += 1
      if (event.type === 'disconnected') this.counters.senderDisconnected += 1
      this.diag(`sender-${event.type}`, {
        dc: event.type === 'dropped' ? (event.dcId ?? 'all') : event.dcId,
        pool: this.senderPool.size()
      })
    }
  )
  /** Secret-free diagnostics counters, appended to the auth-loss log. */
  private counters = {
    readyRebuilds: 0,
    senderCreated: 0,
    senderAbandoned: 0,
    senderDisconnected: 0,
    mainProbes: 0
  }
  /** Serializes log appends so lines never interleave. */
  private logChain: Promise<void> = Promise.resolve()
  /** Set by registerIpcHandlers: pushes state changes to the window. */
  onChange: ((state: TelegramAuthState) => void) | undefined

  authState(): TelegramAuthState {
    return structuredClone(this.auth)
  }

  setReaderCount(count: TelegramReaderCount): void {
    this.readerCount = sanitizeTelegramReaderCount(count) ?? DEFAULT_TELEGRAM_READER_COUNT
    this.senderPool.trim()
  }

  private generationOf(dcId: number): number {
    // Per-DC drops plus the all-DCs epoch under key -1.
    return (this.poolGenerations.get(dcId) ?? 0) + (this.poolGenerations.get(-1) ?? 0)
  }

  private recoveryFor(dcId: number): SingleFlight<MainProbeResult> {
    let flight = this.recoveryFlights.get(dcId)
    if (!flight) {
      flight = new SingleFlight<MainProbeResult>()
      this.recoveryFlights.set(dcId, flight)
    }
    return flight
  }

  /** Disconnects a client with a bound, so a hung socket cannot wedge the
   * lifecycle queue behind it. */
  private async disconnectClient(client: TelegramClient | undefined): Promise<void> {
    if (!client) return
    await Promise.race([
      client.disconnect().catch(() => {}),
      new Promise((resolve) => setTimeout(resolve, 5_000))
    ])
  }

  /** Appends one line to the diagnostics log, serialized. Codes, DC ids and
   * counters only — never the session, credentials, phone or api hash. */
  private appendLog(line: string): Promise<void> {
    this.logChain = this.logChain
      .then(() => appendFile(AUTH_LOSS_LOG_PATH(), line, { encoding: 'utf-8', mode: 0o600 }))
      .catch(() => {})
    return this.logChain
  }

  private diag(event: string, fields: Record<string, string | number> = {}): void {
    const counters = Object.entries(this.counters)
      .map(([key, value]) => `${key}=${value}`)
      .join(' ')
    const extra = Object.entries(fields)
      .map(([key, value]) => `${key}=${value}`)
      .join(' ')
    this.appendLog(
      `${new Date().toISOString()} event=${event}${extra ? ` ${extra}` : ''} ${counters}\n`
    )
  }

  /** Drops the shared sender pool (one DC, or all) and bumps the generation
   * so in-flight readers can tell their pool is already gone. */
  private async dropSenderPool(dcId?: number): Promise<void> {
    if (dcId === undefined) {
      this.poolGenerations.set(-1, (this.poolGenerations.get(-1) ?? 0) + 1)
    } else {
      this.poolGenerations.set(dcId, (this.poolGenerations.get(dcId) ?? 0) + 1)
    }
    await this.senderPool.drop(dcId)
  }

  /** Takes up the proxy route from Settings. The main client is built with its route
   * baked in, so a change while signed in rebuilds it from the same session, and the
   * shared sender pool is dropped so no sender keeps the old route. */
  async setProxy(proxy: ProxyConfig | undefined): Promise<void> {
    const next = proxy ?? { ...DEFAULT_PROXY }
    if (JSON.stringify(next) === JSON.stringify(this.proxy) && !this.proxyRebuildNeeded) return
    // Serialized with every other lifecycle change: a proxy rebuild racing a
    // ready() rebuild used to leave two clients on the same auth key, and the
    // download senders kept the old route under the same login.
    await this.lifecycle.run(async () => {
      if (JSON.stringify(next) === JSON.stringify(this.proxy) && !this.proxyRebuildNeeded) return
      this.proxy = next
      const client = this.client
      if (!client || !this.auth.signedIn) {
        // A sign-in in flight keeps its client; the completed sign-in
        // rebuilds onto the new route instead of staying on the old one.
        if (client) this.proxyRebuildNeeded = true
        return
      }
      this.proxyRebuildNeeded = false
      const session = (client.session as StringSession).save()
      this.client = undefined
      await this.dropSenderPool()
      await this.disconnectClient(client)
      try {
        await this.openWithSessionLocked(session)
        this.auth = { ...this.auth, sessionState: undefined, error: undefined }
      } catch (error) {
        // The session is still stored; only the route failed. That is
        // 'unreachable', never a sign-in prompt, and restore retries it.
        this.client = undefined
        this.auth = {
          ...this.auth,
          signedIn: false,
          sessionState: 'unreachable',
          error: describeError(error)
        }
        this.scheduleRestoreRetry()
      }
      this.onChange?.(this.authState())
    })
  }

  /** Reads the stored credentials and session and, if there is one, reconnects in the
   * background — its answer (signed in, unreachable, or the session was revoked) pushes
   * when it lands. One restore at a time; an unreachable stored session retries itself
   * with backoff instead of presenting as signed out. */
  async restore(): Promise<void> {
    if (this.auth.signedIn) return
    return this.restoreFlight.run(() => this.restoreOnce())
  }

  private scheduleRestoreRetry(): void {
    if (this.restoreTimer) return
    const delay = restoreRetryDelayMs(this.restoreAttempts)
    this.restoreAttempts += 1
    this.restoreTimer = setTimeout(() => {
      this.restoreTimer = undefined
      void this.restore().catch(() => {})
    }, delay)
    this.restoreTimer.unref?.()
  }

  private cancelRestoreRetry(): void {
    if (this.restoreTimer) clearTimeout(this.restoreTimer)
    this.restoreTimer = undefined
    this.restoreAttempts = 0
  }

  private async restoreOnce(): Promise<void> {
    const epoch = this.authEpoch
    const stored = await loadStore()
    const credentials = stored.credentials
      ? (JSON.parse(unseal(stored.credentials) ?? 'null') as TelegramCredentials | null)
      : null
    if (!credentials?.apiId || !credentials.apiHash) {
      // No credentials of the user's own: a bundled build can still offer the QR.
      if (BUNDLED_CREDENTIALS) this.onChange?.(this.authState())
      return
    }
    this.credentials = credentials
    this.usingOwnKeys = stored.ownKeys === true
    this.auth = {
      signedIn: false,
      awaitingCode: false,
      awaitingPassword: false,
      bundled: BUNDLED_CREDENTIALS !== undefined,
      hasOwnKeys: this.usingOwnKeys,
      apiId: credentials.apiId,
      phone: credentials.phone
    }
    if (!stored.session) {
      this.cancelRestoreRetry()
      this.onChange?.(this.authState())
      return
    }
    // A stored session exists: until Telegram itself rejects it, this is
    // 'restoring'/'unreachable', never the sign-in dialog (babak.18).
    this.auth = { ...this.auth, sessionState: 'restoring', error: undefined }
    this.onChange?.(this.authState())
    let opened: TelegramClient | undefined
    try {
      opened = await this.openWithSession(unseal(stored.session) ?? '')
      const me = await raceSignal(opened.getMe(), AbortSignal.timeout(15_000))
      if (epoch !== this.authEpoch) return
      this.sessionCleared = false
      this.cancelRestoreRetry()
      this.auth = {
        ...this.auth,
        signedIn: true,
        sessionState: undefined,
        error: undefined,
        userName: userNameOf(me)
      }
      this.diag('session-restored')
    } catch (error) {
      if (epoch !== this.authEpoch) return
      // Never leave the failed client orphaned and auto-reconnecting beside
      // the next one ready() builds from the same stored session.
      if (opened && this.client === opened) this.client = undefined
      await this.disconnectClient(opened)
      if (isAuthLossError(error)) {
        // Telegram rejected the stored session itself: genuinely signed
        // out, the sign-in prompt is right, and no retry is scheduled.
        await this.logAuthLoss(error, 'restore')
        this.cancelRestoreRetry()
        this.auth = {
          ...this.auth,
          sessionState: undefined,
          ...(this.proxy.enabled ? { error: describeError(error) } : {})
        }
      } else {
        // The tunnel/proxy is down or Telegram unreachable: the session
        // stays saved, the dialog says so, and restore retries with
        // backoff until the route comes back.
        this.auth = {
          ...this.auth,
          sessionState: 'unreachable',
          error: describeError(error)
        }
        this.diag('session-unreachable', { error: authErrorCode(error) })
        this.scheduleRestoreRetry()
      }
    }
    this.onChange?.(this.authState())
  }

  /** Opens a client, serialized with the rest of the lifecycle. A fresh
   * sign-in drops the sender pool first: those senders belong to the old
   * login and must not carry over. */
  private async openWithSession(
    session: string,
    options: { dropPools?: boolean } = {}
  ): Promise<TelegramClient> {
    return this.lifecycle.run(() => this.openWithSessionLocked(session, options))
  }

  private async openWithSessionLocked(
    session: string,
    options: { dropPools?: boolean } = {}
  ): Promise<TelegramClient> {
    if (!this.credentials) throw new Error('Telegram credentials are missing.')
    if (options.dropPools) await this.dropSenderPool()
    // Never overwrite a live client without disconnecting it: an orphaned
    // client keeps auto-reconnecting under the same auth key.
    const previous = this.client
    if (previous) {
      this.client = undefined
      await this.disconnectClient(previous)
    }
    const proxy = this.proxy
    const client = new TelegramClient(
      new StringSession(session),
      this.credentials.apiId,
      this.credentials.apiHash,
      {
        connectionRetries: 3,
        autoReconnect: true,
        // SOCKS through GramJS itself; HTTP(S) through ProxyPromisedSocket. Off: direct.
        proxy: gramjsProxy(proxy) as never,
        networkSocket: proxySocketClass(proxy) as never
      }
    )
    client.setLogLevel(LogLevel.ERROR)
    const connecting = client.connect()
    try {
      // Bounded: this runs under the lifecycle mutex, and a hung proxy
      // connect must not queue every chunk, probe and sign-out behind it.
      await raceSignal(connecting, AbortSignal.timeout(30_000))
    } catch (error) {
      void connecting.then(
        () => this.disconnectClient(client),
        () => {}
      )
      await this.disconnectClient(client)
      throw proxyError(proxy, error)
    }
    this.client = client
    this.clientProxy = JSON.stringify(proxy)
    return client
  }

  /** Connects and sends the login code. A release build has Plexo's own credentials bundled,
   * so only the phone is asked for; otherwise the user's api_id/api_hash come in too. Stops
   * any QR sign-in that was waiting. */
  async startLogin(input: TelegramCredentials): Promise<void> {
    this.cancelRestoreRetry()
    this.authEpoch += 1
    this.qrAbort?.abort()
    // Priority: keys the user just typed, then his own stored pair, then the bundled one.
    const ownApiId = Math.floor(Number(input.apiId))
    const ownGiven = Number.isSafeInteger(ownApiId) && ownApiId > 0 && input.apiHash.trim() !== ''
    const storedOwn =
      this.usingOwnKeys && this.credentials?.apiId && this.credentials.apiHash
        ? this.credentials
        : undefined
    const apiId = ownGiven ? ownApiId : (storedOwn?.apiId ?? BUNDLED_CREDENTIALS?.apiId)
    const apiHash = ownGiven
      ? input.apiHash.trim()
      : (storedOwn?.apiHash ?? BUNDLED_CREDENTIALS?.apiHash)
    const phone = input.phone.trim()
    if (apiId === undefined || !Number.isSafeInteger(apiId) || apiId <= 0)
      throw new Error('Enter the api_id from my.telegram.org.')
    if (!apiHash) throw new Error('Enter the api_hash from my.telegram.org.')
    if (!phone) throw new Error('Enter your phone number.')
    this.usingOwnKeys = ownGiven || !!storedOwn
    this.credentials = { apiId, apiHash, phone }
    try {
      const client = await this.openWithSession('', { dropPools: true })
      const { phoneCodeHash } = await sendCode(client, { apiId, apiHash }, phone)
      this.phoneCodeHash = phoneCodeHash
      this.auth = {
        signedIn: false,
        awaitingCode: true,
        awaitingPassword: false,
        bundled: BUNDLED_CREDENTIALS !== undefined,
        hasOwnKeys: this.usingOwnKeys,
        apiId,
        phone
      }
      this.onChange?.(this.authState())
    } catch (error) {
      this.auth = {
        ...this.auth,
        sessionState: undefined,
        awaitingCode: false,
        awaitingPassword: false,
        error: describeError(error)
      }
      this.onChange?.(this.authState())
      throw error
    }
  }

  /** Starts a QR sign-in: the dialog is fed fresh login tokens (rendered as a QR that Telegram
   * rotates) until the user scans one from Settings → Devices. Needs credentials — Plexo's
   * own when bundled, else the user's from an earlier sign-in. A two-step-verification
   * account moves the dialog on to its password step after the scan. */
  async startQrLogin(): Promise<void> {
    this.cancelRestoreRetry()
    this.authEpoch += 1
    this.qrAbort?.abort()
    const credentials =
      this.credentials ?? (BUNDLED_CREDENTIALS ? { ...BUNDLED_CREDENTIALS, phone: '' } : undefined)
    if (!credentials) {
      throw new Error(
        'This build has no Telegram credentials — enter your own api_id/api_hash once and the QR works from the next launch.'
      )
    }
    this.credentials = credentials
    const abort = new AbortController()
    this.qrAbort = abort
    const client = await this.openWithSession('', { dropPools: true })
    const pushQr = async (token: Buffer): Promise<void> => {
      const dataUrl = await QRCode.toDataURL(`tg://login?token=${token.toString('base64url')}`, {
        margin: 1,
        width: 232
      })
      this.auth = {
        signedIn: false,
        awaitingCode: false,
        awaitingPassword: false,
        awaitingQr: true,
        qrDataUrl: dataUrl,
        bundled: BUNDLED_CREDENTIALS !== undefined,
        hasOwnKeys: this.usingOwnKeys,
        apiId: credentials.apiId,
        error: undefined
      }
      this.onChange?.(this.authState())
    }
    this.auth = {
      signedIn: false,
      awaitingCode: false,
      awaitingPassword: false,
      awaitingQr: true,
      bundled: BUNDLED_CREDENTIALS !== undefined,
      hasOwnKeys: this.usingOwnKeys,
      apiId: credentials.apiId
    }
    this.onChange?.(this.authState())
    try {
      await signInUserWithQrCode(
        client,
        { apiId: credentials.apiId, apiHash: credentials.apiHash },
        {
          qrCode: async ({ token }) => {
            // GramJS's QR params carry no abort hook: cancelling throws from inside the
            // callback instead, which ends the helper's polling loop.
            if (abort.signal.aborted) throw new Error('QR sign-in cancelled')
            await pushQr(token)
          },
          onError: (error) => {
            reportFailure('telegram', error)
            this.auth = { ...this.auth, error: describeError(error) }
            this.onChange?.(this.authState())
          }
        }
      )
      if (abort.signal.aborted) return
      await this.completeSignIn(client)
    } catch (error) {
      if (abort.signal.aborted) return
      if (isPasswordNeededError(error)) {
        // The scan went through and the account has two-step verification: the dialog asks
        // for its password, and CheckPassword finishes the sign-in as in the phone flow.
        // GramJS reports this as a plain "Account has 2FA enabled." Error here, not as
        // SESSION_PASSWORD_NEEDED — see authErrors.ts.
        this.auth = {
          ...this.auth,
          awaitingQr: false,
          awaitingPassword: true,
          error: undefined
        }
        this.onChange?.(this.authState())
        return
      }
      reportFailure('telegram', error)
      this.auth = { ...this.auth, awaitingQr: false, error: describeError(error) }
      this.onChange?.(this.authState())
    }
  }

  /** Accepts the login code. Wrong codes keep the dialog asking; a password requirement moves
   * it on to the password. */
  async submitCode(code: string): Promise<void> {
    const client = this.client
    if (!client || !this.credentials || !this.phoneCodeHash) {
      throw new Error('Start the sign-in again: the code was sent too long ago.')
    }
    try {
      const result = await client.invoke(
        new Api.auth.SignIn({
          phoneNumber: this.credentials.phone,
          phoneCodeHash: this.phoneCodeHash,
          phoneCode: code.trim()
        })
      )
      await this.completeSignIn(client)
      void result
    } catch (error) {
      if (isPasswordNeededError(error)) {
        this.auth = { ...this.auth, awaitingCode: false, awaitingPassword: true, error: undefined }
        this.onChange?.(this.authState())
        return
      }
      reportFailure('telegram', error)
      this.auth = { ...this.auth, error: describeError(error) }
      this.onChange?.(this.authState())
      return
    }
  }

  /** Accepts the two-step-verification password. */
  async submitPassword(password: string): Promise<void> {
    const client = this.client
    if (!client) throw new Error('Start the sign-in again.')
    try {
      const pwdInfo = await client.invoke(new Api.account.GetPassword())
      const srp = await computeCheck(pwdInfo, password)
      await client.invoke(new Api.auth.CheckPassword({ password: srp }))
      await this.completeSignIn(client)
    } catch (error) {
      reportFailure('telegram', error)
      this.auth = { ...this.auth, error: describeError(error) }
      this.onChange?.(this.authState())
    }
  }

  private async completeSignIn(client: TelegramClient): Promise<void> {
    // Serialized with logout/authLoss/setProxy: a completion racing a
    // sign-out must not resurrect a cleared session or be cleared by a
    // stale loss report from the previous login.
    await this.lifecycle.run(async () => {
      if (this.client !== client) return
      await this.completeSignInLocked(client)
    })
    // A proxy change arrived mid-sign-in: rebuild onto the new route now.
    if (this.proxyRebuildNeeded && this.auth.signedIn) {
      await this.setProxy(this.proxy).catch(() => {})
    }
  }

  private async completeSignInLocked(client: TelegramClient): Promise<void> {
    this.cancelRestoreRetry()
    this.sessionCleared = false
    if (this.clientProxy !== JSON.stringify(this.proxy)) this.proxyRebuildNeeded = true
    // The session is the StringSession this client was built with; its base class types save()
    // as void.
    const session = (client.session as StringSession).save()
    const credentials = this.credentials!
    let userName: string | undefined
    try {
      userName = userNameOf(await client.getMe())
    } catch {
      // The name is display-only.
    }
    this.auth = {
      signedIn: true,
      awaitingCode: false,
      awaitingPassword: false,
      bundled: BUNDLED_CREDENTIALS !== undefined,
      hasOwnKeys: this.usingOwnKeys,
      apiId: credentials.apiId,
      phone: credentials.phone,
      userName,
      error: undefined
    }
    await saveStore({
      credentials: seal(JSON.stringify(credentials)),
      session: seal(session),
      ownKeys: this.usingOwnKeys === true || undefined
    })
    this.onChange?.(this.authState())
  }

  /** Signs out and forgets everything stored. Downloads under way fail with "signed out". */
  async logout(): Promise<void> {
    await this.lifecycle.run(() => this.logoutLocked())
  }

  private async logoutLocked(): Promise<void> {
    this.cancelRestoreRetry()
    this.authEpoch += 1
    this.qrAbort?.abort()
    await this.dropSenderPool()
    try {
      if (this.client) {
        await raceSignal(this.client.invoke(new Api.auth.LogOut()), AbortSignal.timeout(10_000))
      }
    } catch {
      // Logging out server-side is best-effort; the local session goes regardless.
    }
    await this.disconnectClient(this.client)
    this.client = undefined
    this.sessionCleared = true
    this.phoneCodeHash = undefined
    // The api registration isn't the account — the session was. Keeping it lets the next
    // sign-in lead with the QR instead of the api form.
    const credentials =
      this.credentials ?? (BUNDLED_CREDENTIALS ? { ...BUNDLED_CREDENTIALS, phone: '' } : undefined)
    this.credentials = credentials
    this.auth = {
      signedIn: false,
      awaitingCode: false,
      awaitingPassword: false,
      bundled: BUNDLED_CREDENTIALS !== undefined,
      hasOwnKeys: this.usingOwnKeys,
      ...(credentials && { apiId: credentials.apiId })
    }
    if (credentials) {
      await saveStore({
        credentials: seal(JSON.stringify(credentials)),
        ownKeys: this.usingOwnKeys === true || undefined
      }).catch(() => {})
    } else {
      await rm(STORE_PATH(), { force: true }).catch(() => {})
    }
    this.onChange?.(this.authState())
  }

  /** The signed-in client, connecting if this is the first use this launch.
   * Serialized: concurrent callers during a drop used to each reconnect and
   * rebuild independently, orphaning duplicate clients on the same auth key. */
  private async ready(): Promise<TelegramClient> {
    return this.lifecycle.run(async () => {
      if (this.client && this.client.connected === false) {
        // The main connection dropped and GramJS didn't bring it back: requests over it
        // hang instead of failing, which used to stall every download at zero until the
        // app was restarted. Reconnect it, and if that fails rebuild the client from the
        // same session — what relaunching the app did, without the relaunch.
        const client = this.client
        const connecting = client.connect()
        try {
          await raceSignal(connecting, AbortSignal.timeout(15_000))
        } catch {
          // The connect may still land after the timeout: kill the client
          // whenever it does, so it cannot revive beside its replacement.
          void connecting.then(
            () => this.disconnectClient(client),
            () => {}
          )
          const session = (client.session as StringSession).save()
          this.client = undefined
          await this.disconnectClient(client)
          this.counters.readyRebuilds += 1
          this.diag('ready-rebuild', { pool: this.senderPool.size() })
          await this.openWithSessionLocked(session)
        }
      }
      if (!this.client) {
        const stored = await loadStore()
        const session = stored.session ? (unseal(stored.session) ?? '') : ''
        if (!session || !this.credentials) throw new Error('Sign in to Telegram first.')
        await this.openWithSessionLocked(session)
      }
      return this.client!
    })
  }

  /** Probes the main connection after a file-DC auth error. Only an auth
   * code from the main DC itself proves the login dead; a probe that cannot
   * reach Telegram (proxy down, timeout) is 'network' and must never clear
   * the stored session. */
  private async probeMain(): Promise<MainProbeResult> {
    // Already signed out (logout or a proven loss): late file-DC errors are
    // auth failures, not transient ones to retry forever.
    if (this.sessionCleared) return 'auth-dead'
    this.counters.mainProbes += 1
    try {
      const client = await this.ready()
      await raceSignal(client.getMe(), AbortSignal.timeout(10_000))
      this.diag('main-probe', { result: 'alive' })
      return 'alive'
    } catch (error) {
      const result = probeResultOf(error)
      this.diag('main-probe', { result, error: authErrorCode(error) })
      return result
    }
  }

  /** One page of Saved Messages media, newest first; `offsetId` asks for older ones. */
  async listMediaPage(offsetId?: number, limit?: number): Promise<TelegramMediaPage> {
    const client = await this.ready()
    const count = Math.min(Math.max(limit ?? LIST_PAGE, 1), 100)
    let messages
    try {
      messages = await client.getMessages('me', {
        limit: count,
        ...(offsetId !== undefined ? { offsetId } : {})
      })
    } catch (error) {
      if (isAuthLossError(error)) {
        await this.authLoss(error, 'listing', undefined, client)
        throw new TelegramFileError(
          'auth',
          'This Telegram session signed out. Sign in again.',
          undefined,
          error
        )
      }
      throw error
    }
    const items: TelegramMediaItem[] = []
    for (const message of messages) {
      if (!message.media) continue
      const described = describeMedia(message.id, message.media)
      if (!described) continue
      const { media, ...item } = described
      items.push({
        ...item,
        messageId: message.id,
        date: message.date ?? 0,
        thumbnail: thumbnailOf(media)
      })
    }
    const exhausted = messages.length < count
    const oldest = messages.at(-1)?.id
    return {
      items,
      nextOffsetId: !exhausted && oldest !== undefined ? oldest : undefined,
      exhausted
    }
  }

  /** A message's media, classified and sized, as starting a download of it needs. */
  private async locate(messageId: number): Promise<LocatedMedia> {
    const client = await this.ready()
    const [message] = await client.getMessages('me', { ids: [messageId] })
    if (!message?.media) {
      throw new Error("That message's media is gone from Saved Messages.")
    }
    const described = describeMedia(message.id, message.media)
    if (!described) throw new Error("That message's media isn't downloadable.")
    if (described.type === 'photo' && described.media instanceof Api.MessageMediaPhoto) {
      const photo = described.media.photo
      if (photo instanceof Api.Photo) {
        const largest = photo.sizes
          .filter((entry): entry is Api.PhotoSize => entry instanceof Api.PhotoSize)
          .sort((a, b) => b.w * b.h - a.w * a.h)[0]
        return {
          location: new Api.InputPhotoFileLocation({
            id: photo.id,
            accessHash: photo.accessHash,
            fileReference: photo.fileReference,
            thumbSize: largest?.type ?? ''
          }),
          dcId: photo.dcId,
          size: null,
          mediaType: 'photo',
          fileName: described.fileName,
          mimeType: described.mimeType,
          fileId: described.fileId
        }
      }
    } else if (described.media instanceof Api.MessageMediaDocument) {
      const document = described.media.document
      if (document instanceof Api.Document) {
        return {
          location: new Api.InputDocumentFileLocation({
            id: document.id,
            accessHash: document.accessHash,
            fileReference: document.fileReference,
            thumbSize: ''
          }),
          dcId: document.dcId,
          size: Number(document.size),
          mediaType: described.type,
          fileName: described.fileName,
          mimeType: described.mimeType,
          fileId: described.fileId
        }
      }
    }
    throw new Error("That message's media isn't downloadable.")
  }

  /** What starting a download shows before it begins: its name and size. */
  async mediaInfo(messageId: number): Promise<{
    fileName: string
    totalBytes: number
    mimeType: string
    mediaType: TelegramMediaType
    fileId: string
  }> {
    const located = await this.locate(messageId)
    return {
      fileName: located.fileName,
      totalBytes: located.size ?? 0,
      mimeType: located.mimeType,
      mediaType: located.mediaType,
      fileId: located.fileId
    }
  }

  /** The bytes of one media file, for a download's transfer. The location is looked up lazily
   * (on the first request), and refetched when Telegram says its reference went stale — which
   * it does within a day, so a paused download's resume rebuilds it rather than failing.
   *
   * Every connection — the main client's and each exported sender's — takes the one
   * proxy route (or direct, when the proxy is off): no interface binding, so downloads
   * work with TUN off while the rest of the computer stays direct. */
  async fileSource(messageId: number): Promise<TelegramFileSource> {
    await this.ready()
    let located: LocatedMedia | null = null
    let locating: Promise<LocatedMedia> | undefined
    const locateNow = async (): Promise<LocatedMedia> => {
      // Readers arriving together share one lookup, and a lookup over a dead main
      // connection times out instead of holding every reader at zero forever.
      locating ??= raceSignal(this.locate(messageId), AbortSignal.timeout(30_000)).finally(() => {
        locating = undefined
      })
      try {
        return await locating
      } catch (error) {
        if (error instanceof TelegramFileError) throw error
        if (isAuthLossError(error)) {
          // A main-DC auth rejection while locating: probe before signing
          // out, exactly as for a file-DC rejection, and retry the lookup
          // once if the session proves alive.
          try {
            return await handleFileAuthError({
              probe: () => this.probeMain(),
              dropPool: () => this.dropSenderPool(),
              retry: () => raceSignal(this.locate(messageId), AbortSignal.timeout(30_000)),
              onAuthDead: () => this.authLoss(error, 'file download'),
              isAuthError: isAuthLossError
            })
          } catch (recoveryError) {
            if (recoveryError instanceof AuthDeadError) {
              throw new TelegramFileError(
                'auth',
                'This Telegram session signed out. Sign in again.',
                undefined,
                error
              )
            }
            if (recoveryError instanceof AuthTransientError) {
              throw new TelegramFileError(
                'network',
                'Telegram rejected the lookup; the session was kept and it will be retried.',
                undefined,
                error
              )
            }
            throw recoveryError
          }
        }
        throw new TelegramFileError('missing', describeError(error), undefined, error)
      }
    }
    let sourceDisposed = false

    interface Attempt {
      entry?: SenderPoolEntry<MTProtoSender>
      generation: number
    }

    const requestChunk = async (
      offset: number,
      limit: number,
      guard: AbortSignal,
      attempt: Attempt,
      interfaceId?: string
    ): Promise<Buffer> => {
      void interfaceId // attribution only; the route is the proxy either way
      attempt.generation = this.generationOf(located!.dcId)
      let entry: SenderPoolEntry<MTProtoSender>
      try {
        // Building a connection is bounded by the same guard as the request: over a dead
        // main connection it used to hang here, outside any timeout, at zero speed. A
        // creation the guard abandons is disconnected when it settles (senderPool.ts).
        entry = await this.senderPool.acquire(located!.dcId, guard, async () => {
          const created = await this.createSender(located!.dcId)
          // The pool was dropped (proxy change, stall, auth recovery) while
          // this sender connected: it belongs to the old route/pool and must
          // not land in the new one.
          if (attempt.generation !== this.generationOf(located!.dcId)) {
            if (created.owned) void created.sender.disconnect().catch(() => {})
            throw new TelegramFileError(
              'network',
              'The Telegram connection route changed; the chunk will be retried.'
            )
          }
          return created
        })
      } catch (error) {
        if (guard.reason?.name === 'TimeoutError') {
          throw new TelegramFileError(
            'network',
            'The connection to Telegram timed out — it will be rebuilt and the download retried.',
            undefined,
            error
          )
        }
        throw error
      }
      attempt.entry = entry
      let outcome: 'ok' | 'transient' | 'evict' | 'neutral' = 'neutral'
      try {
        // The main client may have been rebuilt since this source opened; the
        // sender carries its own authorization, so invoke through the current
        // client rather than a captured, possibly disconnected one. Inside
        // the try, so a ready() failure still releases the sender's load.
        const client = await raceSignal(this.ready(), guard)
        if (guard.aborted) throw guard.reason ?? new Error('Aborted')
        const request = client.invokeWithSender(
          new Api.upload.GetFile({
            location: located!.location,
            offset: bigInt(offset),
            limit
          }),
          entry.sender
        )
        const result = await raceSignal(request, guard)
        if (result instanceof Api.upload.FileCdnRedirect) {
          throw new TelegramFileError(
            'other',
            'Telegram served this file from a CDN, which Plexo can’t fetch.'
          )
        }
        outcome = 'ok'
        return result.bytes
      } catch (error) {
        // babak.18: only a killed auth key evicts a sender at once. A
        // transient failure (tunnel drop, chunk timeout, closed socket)
        // keeps it — GramJS auto-reconnects the sender with the same key
        // and resends pending requests, while evicting minted a fresh
        // sender per reader per drop and churned the pool to nothing.
        // The pool retires a sender after repeated transient failures
        // with no chunk landing. The reader's own abort (pause/stop) is
        // neutral: the run is ending, the sender is not at fault.
        if (isAuthLossError(error)) {
          outcome = 'evict'
        } else if (
          guard.reason?.name === 'TimeoutError' ||
          (error instanceof TelegramFileError && error.kind === 'network') ||
          /NetSocket was closed|Connection closed|socket hang up|ECONNRESET|EPIPE/.test(
            describeError(error)
          )
        ) {
          outcome = 'transient'
        }
        throw error
      } finally {
        this.senderPool.release(entry, outcome)
      }
    }

    return {
      get unknownSize(): boolean {
        return located?.size === null
      },
      dispose: async (): Promise<void> => {
        // The senders are the service's shared pool now, reused by the next
        // download; disposing a source only stops this source. The pool is
        // dropped on logout, proven auth loss, a proxy change, or a stall
        // recovery's dropConnections().
        sourceDisposed = true
      },
      dropConnections: async (): Promise<void> => {
        // babak.18: a stall/reset/resume no longer drops the sender pool.
        // Dropping on every stall rebuilt all senders (connect + auth
        // export/import each) exactly when the tunnel was already failing,
        // which is the churn that kept downloads at zero. The senders
        // auto-reconnect with their auth keys and the restarted readers
        // reacquire them; a sender that keeps failing transiently retires
        // through the pool, and logout/proxy-change/auth-recovery still
        // drop the pool for real.
        this.diag('stall-keep-pool', {
          dc: located?.dcId ?? 'unknown',
          pool: this.senderPool.size()
        })
      },
      refresh: async (): Promise<void> => {
        // The reference went stale (Telegram's expire within a day): find the message again,
        // so the next request carries a fresh reference. The transfer drives this — see
        // telegramTransfer.ts.
        located = await locateNow()
      },
      request: async (
        offset: number,
        limit: number,
        signal: AbortSignal,
        interfaceId?: string
      ): Promise<Buffer> => {
        if (sourceDisposed) {
          throw new TelegramFileError('other', 'This download was stopped.')
        }
        if (!located) located = await locateNow()
        // A hung connection must not hold a reader past half a minute; the transfer retries
        // on this connection if it recovers, or the pool replaces it if it doesn't.
        const attempt: Attempt = { generation: this.generationOf(located!.dcId) }
        const freshGuard = (): AbortSignal => AbortSignal.any([signal, AbortSignal.timeout(30_000)])
        try {
          return await requestChunk(offset, limit, freshGuard(), attempt, interfaceId)
        } catch (error) {
          if (error instanceof TelegramFileError || signal.aborted) throw error
          if (isAuthLossError(error)) {
            // A file-DC key died. That is not proof the login died — probe
            // the main connection before even thinking about signing out.
            // A reader whose pool was already rebuilt by another reader's
            // recovery just retries on the new pool.
            const retry = (): Promise<Buffer> =>
              requestChunk(
                offset,
                limit,
                freshGuard(),
                { generation: this.generationOf(located!.dcId) },
                interfaceId
              )
            try {
              if (attempt.generation !== this.generationOf(located!.dcId)) {
                try {
                  return await retry()
                } catch (retryError) {
                  if (!isAuthLossError(retryError)) throw retryError
                }
              }
              const recovered = await handleFileAuthError({
                // One probe and one pool rebuild per incident, shared by
                // every reader that hit the dead keys together.
                probe: () =>
                  this.recoveryFor(located!.dcId).run(async () => {
                    const result = await this.probeMain()
                    // Drop once per incident: if the generation already
                    // moved, another reader's recovery rebuilt this pool
                    // and dropping again would kill its fresh senders.
                    if (
                      result === 'alive' &&
                      attempt.generation === this.generationOf(located!.dcId)
                    ) {
                      await this.dropSenderPool(located!.dcId)
                      // The DC's stored auth key is the dead one every
                      // sender shared: clear it once, here, so the rebuild
                      // mints a fresh key and imports the authorization
                      // onto it. (GramJS used to clear it racily from
                      // inside whichever sender noticed first — see
                      // createSender.) The main DC's key is never touched.
                      const client = this.client
                      if (client && (client.session.dcId ?? 0) !== located!.dcId) {
                        ;(
                          client.session as unknown as {
                            setAuthKey(key: undefined, dcId: number): void
                          }
                        ).setAuthKey(undefined, located!.dcId)
                      }
                    }
                    return result
                  }),
                dropPool: async () => {},
                retry,
                onAuthDead: () => this.authLoss(error, 'file download', located?.dcId),
                isAuthError: isAuthLossError
              })
              this.diag('file-auth-recovered', {
                dc: located?.dcId ?? 'unknown',
                pool: this.senderPool.size()
              })
              return recovered
            } catch (recoveryError) {
              if (recoveryError instanceof AuthDeadError) {
                throw new TelegramFileError(
                  'auth',
                  'This Telegram session signed out. Sign in again.',
                  undefined,
                  error
                )
              }
              if (recoveryError instanceof AuthTransientError) {
                this.diag('file-auth-recovered', {
                  dc: located?.dcId ?? 'unknown',
                  pool: this.senderPool.size()
                })
                throw new TelegramFileError(
                  'network',
                  'Telegram rejected a download connection; the session was kept and the chunk will be retried.',
                  undefined,
                  error
                )
              }
              if (recoveryError instanceof TelegramFileError || signal.aborted) {
                throw recoveryError
              }
              throw asFileError(recoveryError)
            }
          }
          if (error instanceof FileMigrateError) {
            // The connections target the wrong DC now: drop them and follow the file.
            await this.dropSenderPool(located?.dcId)
            located = { ...located!, dcId: error.newDc }
            return await requestChunk(
              offset,
              limit,
              freshGuard(),
              { generation: this.generationOf(located!.dcId) },
              interfaceId
            )
          }
          throw asFileError(error)
        }
      }
    }
  }

  /** Appends the exact cause of a dead session to the log — timestamp, where it was
   * detected, Telegram's code, and the DC ids, nothing secret. Diagnosis only: it
   * changes no connection or download behaviour. */
  private async logAuthLoss(
    error: unknown,
    context: 'file download' | 'listing' | 'restore',
    fileDcId?: number
  ): Promise<void> {
    const mainDcId = this.client?.session.dcId
    await this.appendLog(
      `${new Date().toISOString()} context=${context} error=${authErrorCode(error)} ` +
        `mainDc=${mainDcId ?? 'unknown'} fileDc=${fileDcId ?? 'unknown'}\n`
    )
  }

  /** Telegram rejected the login itself (a revoked or expired session, or a killed key): the
   * dialog goes back to sign-in, the api registration stays so the QR still leads, and the
   * dead session is cleared so a relaunch doesn't reconnect (and fail) every time. */
  private async authLoss(
    error: unknown,
    context: 'file download' | 'listing',
    fileDcId?: number,
    expectedClient?: TelegramClient
  ): Promise<void> {
    // One sign-out however many readers report it together (five did, on
    // 2026-12-21), serialized with the rest of the lifecycle, one log line.
    await this.authLossFlight.run(() =>
      this.lifecycle.run(async () => {
        if (this.sessionCleared) return
        // A stale report from a previous login must not clear the new one.
        if (expectedClient && this.client !== expectedClient) return
        this.cancelRestoreRetry()
        this.authEpoch += 1
        this.sessionCleared = true
        await this.logAuthLoss(error, context, fileDcId)
        await this.dropSenderPool()
        this.qrAbort?.abort()
        await this.disconnectClient(this.client)
        this.client = undefined
        this.phoneCodeHash = undefined
        const credentials = this.credentials
        this.auth = {
          signedIn: false,
          awaitingCode: false,
          awaitingPassword: false,
          bundled: BUNDLED_CREDENTIALS !== undefined,
          hasOwnKeys: this.usingOwnKeys,
          ...(credentials && {
            apiId: credentials.apiId,
            phone: credentials.phone
          })
        }
        if (credentials) {
          await saveStore({
            credentials: seal(JSON.stringify(credentials)),
            ownKeys: this.usingOwnKeys === true || undefined
          }).catch(() => {})
        } else {
          await rm(STORE_PATH(), { force: true }).catch(() => {})
        }
        this.onChange?.(this.authState())
      })
    )
  }

  /** One fresh connection to `dcId` under this login: a GramJS exported sender, connected and
   * authorized explicitly. The client's own connect helper is deliberately not used — it
   * writes the authorization handshake into a shared init object, so several connections
   * created at once clobber each other's handshake (AUTH_BYTES_INVALID). The connection
   * takes the same proxy route as the main client. A failed build fails as a network
   * error and the transfer retries with backoff (babak.18 removed the fallback to
   * GramJS's shared borrowed sender: its internal reconnect loop kept retrying
   * orphaned behind our timeout, another churn source on a dead tunnel). */
  private async createSender(dcId: number): Promise<{ sender: MTProtoSender; owned: boolean }> {
    // While the DC has no stored auth key (first use, or cleared by an auth
    // recovery), exactly one creation mints it; concurrent creations would
    // each mint their own key and race overwriting the session's. Once a
    // key exists every sender shares it and creations run in parallel
    // (gated by the pool).
    const client = await this.ready()
    const hasKey = (): boolean =>
      !!(
        client.session as unknown as {
          getAuthKey(dcId: number): { getKey(): unknown } | undefined
        }
      )
        .getAuthKey(dcId)
        ?.getKey()
    if (!hasKey()) {
      let mutex = this.keyMintMutexes.get(dcId)
      if (!mutex) {
        mutex = new Mutex()
        this.keyMintMutexes.set(dcId, mutex)
      }
      let created: { sender: MTProtoSender; owned: boolean } | undefined
      await mutex.run(async () => {
        if (!hasKey()) created = await this.createSenderOnce(dcId)
      })
      if (created) return created
    }
    return this.createSenderOnce(dcId)
  }

  private async createSenderOnce(dcId: number): Promise<{ sender: MTProtoSender; owned: boolean }> {
    const client = await this.ready()
    const internals = client as unknown as {
      _createExportedSender(dcId: number): MTProtoSender
      _connection: new (options: {
        ip: string
        port: number
        dcId: number
        loggers: unknown
        proxy: unknown
        testServers: unknown
        socket: unknown
      }) => Parameters<MTProtoSender['connect']>[0]
      _proxy: unknown
      _log: unknown
      testServers: unknown
      networkSocket: unknown
      _initRequest: Api.InvokeWithLayer
      getSender(dcId: number): Promise<MTProtoSender>
    }
    let sender: MTProtoSender | undefined
    let connecting: Promise<void> | undefined
    try {
      sender = internals._createExportedSender(dcId)
      // GramJS wires every exported sender's bad-auth-key handler to
      // _cleanupExportedSender, which wipes the DC's auth key from the
      // session and disconnects the client's borrowed sender. All our
      // senders share that one key, so the first sender to see
      // AUTH_KEY_UNREGISTERED (or a 404) silently unregistered the key
      // under the other seven — and under every sender built after it,
      // until one minted a replacement. Our own recovery owns this now:
      // probe main, drop the pool once, clear the key once, rebuild.
      ;(sender as unknown as { _onConnectionBreak?: unknown })._onConnectionBreak = undefined
      // The data center's address; an existing key for it says to ask the -1 test DC list
      // instead, as the client's own connect helper does.
      const hasKey = !!sender.authKey?.getKey()
      const dc = await client.getDC(dcId, hasKey)
      const proxy = this.proxy
      const connection = new internals._connection({
        ip: dc.ipAddress,
        port: dc.port,
        dcId,
        loggers: internals._log,
        // SOCKS: GramJS's socket speaks it from this. HTTP(S): the socket class
        // tunnels itself and this stays undefined. Off: direct.
        proxy: gramjsProxy(proxy),
        testServers: internals.testServers,
        socket: proxySocketClass(proxy) ?? internals.networkSocket
      })
      // A connection attempt that hangs (an unreachable DC) must not hold the download; the
      // loser of the race is disconnected and the client's shared sender carries on instead.
      connecting = (async (): Promise<void> => {
        await sender!.connect(connection, false)
        // Another data center needs this login's authorization exported to it — per sender,
        // with the client's own identity copied in rather than its shared init object.
        if ((client.session.dcId ?? 0) !== dcId) {
          const auth = await client.invoke(new Api.auth.ExportAuthorization({ dcId }))
          const identity =
            internals._initRequest.query instanceof Api.InitConnection
              ? internals._initRequest.query
              : undefined
          await sender!.send(
            new Api.InvokeWithLayer({
              layer: LAYER,
              query: new Api.InitConnection({
                apiId: identity?.apiId ?? this.credentials!.apiId,
                deviceModel: identity?.deviceModel ?? 'Desktop',
                systemVersion: identity?.systemVersion ?? 'unknown',
                appVersion: identity?.appVersion ?? 'Plexo Babak',
                systemLangCode: identity?.systemLangCode ?? 'en',
                langPack: identity?.langPack ?? '',
                langCode: identity?.langCode ?? 'en',
                query: new Api.auth.ImportAuthorization({ id: auth.id, bytes: auth.bytes })
              })
            })
          )
        }
        ;(sender as unknown as { dcId: number }).dcId = dcId
        ;(sender as unknown as { _authenticated: boolean })._authenticated = true
      })()
      void connecting!.catch(() => {})
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error('Timed out connecting to Telegram')),
          15_000
        )
        timer.unref()
        connecting!.then(
          () => {
            clearTimeout(timer)
            resolve()
          },
          (cause: unknown) => {
            clearTimeout(timer)
            reject(cause)
          }
        )
      })
      return { sender, owned: true }
    } catch (cause) {
      if (sender) {
        const doomed = sender
        void doomed.disconnect().catch(() => {})
        // The connect may still land and authorize after the timeout:
        // disconnect again whenever it settles, so it cannot live orphaned.
        void connecting?.then(
          () => doomed.disconnect().catch(() => {}),
          () => {}
        )
      }
      const error = proxyError(this.proxy, cause)
      throw new TelegramFileError('network', error.message, undefined, error)
    }
  }
}

function userNameOf(user: Api.TypeUser): string | undefined {
  if (user instanceof Api.User) {
    return [user.firstName, user.lastName].filter(Boolean).join(' ') || user.username || undefined
  }
  return undefined
}
