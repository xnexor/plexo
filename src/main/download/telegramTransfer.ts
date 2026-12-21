import type {
  DownloadStatus,
  HttpBlockState,
  StartTelegramDownloadRequest,
  TelegramDownloadNetwork,
  TelegramReaderState
} from '../../shared/types'
import { describeError } from '../../shared/errors'
import { DEFAULT_TELEGRAM_READER_COUNT, telegramReaderPoolSize } from '../../shared/telegramReaders'
import { advanceBlock } from './blockProgress'
import {
  delay,
  recomputeAggregates,
  type Transfer,
  type TransferHost,
  type TelegramTransferTarget
} from './transfer'

/**
 * Where a Telegram file's bytes come from: the telegram module's client, speaking MTProto. One
 * request asks for up to 1 MiB at a 4096-aligned offset — upload.GetFile's own shape — and an
 * empty answer means the end of the file (only a photo's download runs to one: Telegram doesn't
 * say a photo's size ahead of time).
 */
export interface TelegramFileSource {
  /** True when the size is unknown (a photo): requests run until an empty answer. */
  unknownSize: boolean
  request(
    offset: number,
    limit: number,
    signal: AbortSignal,
    /** The network this chunk must leave through, when the reader has one. */
    interfaceId?: string
  ): Promise<Buffer>
  /** The file's reference went stale (Telegram expires them within a day): find the file
   * again, so the next request carries a fresh one. */
  refresh(): Promise<void>
  /** Closes the connections this source opened. Best-effort; safe to repeat. */
  dispose(): Promise<void>
  /** Drops the underlying connections so the next source rebuilds them fresh
   * (a stall recovery). Awaited before replacements start, so the new pool
   * does not overlap the old one still closing. */
  dropConnections?(): Promise<void>
}

/** Why a request failed, as the transfer acts on it. */
export type TelegramFileErrorKind = 'rate' | 'network' | 'auth' | 'missing' | 'other'

export class TelegramFileError extends Error {
  constructor(
    readonly kind: TelegramFileErrorKind,
    message: string,
    /** For 'rate': how long Telegram asked to be left alone, in seconds. */
    readonly waitSeconds?: number,
    cause?: unknown
  ) {
    super(message, { cause })
  }
}

/** upload.GetFile answers at most 1 MiB, at offsets and limits divisible by 4096 — and
 * sometimes less, capped per region of the file, so the size adapts (see asOutcome). */
export const FILE_CHUNK_BYTES = 1024 * 1024
/** Readers, each holding one dedicated connection to Telegram's DC under the same login —
 * the shape of a fast download in Telegram's own desktop client. */
/** The default pool; Settings can lower it to 4 or raise it to 12 or 16 (see shared/telegramReaders). */
export const READER_POOL = DEFAULT_TELEGRAM_READER_COUNT
const MAX_RETRIES = 12
const RETRY_BASE_MS = 1_000
const RETRY_MAX_MS = 30_000
/** Readers that gave up on a dropped connection since the last chunk landed, before the
 * whole download does: a dead reader is replaced (its connection rebuilt) rather than
 * failing a download the other networks are still carrying. Bounded, so a Telegram that
 * stays unreachable still ends the download — resumable — instead of looping forever. */
const MAX_DEAD_READERS = 16 * 2
/** A rate-limit wait longer than this ends the download (resumable) rather than holding it. */
const RATE_WAIT_MAX_MS = 120_000
/** The most times a download re-locates its file over stale references. */
const MAX_REFERENCE_REFRESHES = 5
/** No bytes written for this long while a download should be moving means something is
 * hung without an error to retry on — a source still opening, a stale-reference refresh,
 * a disk write, or the one reader holding the last block. The individual Telegram request
 * already times out at 30 s (see telegram/service.ts); this watchdog covers the waits
 * around it, which have no signal of their own. 45 s is past that request timeout plus a
 * first retry, so a merely slow chunk is not restarted for being slow. */
export const TELEGRAM_STALL_TIMEOUT_MS = 45_000
/** Consecutive stall recoveries with no byte landing between them before the download
 * fails (resumable) with the stall as its reason, instead of rebuilding forever. */
const MAX_STALL_RECOVERIES = 6
/** The stall threshold doubles after each fruitless recovery, up to this: a Telegram or
 * network that stays dead is asked again ever less often, never hammered. */
const MAX_STALL_TIMEOUT_MS = 300_000

export interface TelegramTransferOptions {
  stallTimeoutMs?: number
  maxStallTimeoutMs?: number
  maxStallRecoveries?: number
}

interface ReaderRuntime {
  id: number
  controller: AbortController
  /** Cuts its waits short when the run stops. */
  wait: AbortSignal
  failures: number
  /** Ramp-up: how long this reader waits before its first request (see addReader). */
  startDelayMs: number
}

type BlockOutcome =
  | { type: 'completed' }
  | { type: 'stopped' }
  | { type: 'retry'; waitMs: number }
  | { type: 'give-up'; error: unknown; fatal?: boolean }

/** A chunk request already in flight, settled with an Error rather than rejecting, so a
 * prefetch outliving its reader can never be an unhandled rejection. */
interface Prefetch {
  block: HttpBlockState
  /** The file offset this request asks for. */
  offset: number
  /** The network this chunk was requested through: what its bytes are credited to. */
  networkId: string
  /** How many bytes were asked for: a shorter answer is the end of an unknown-size file. */
  limit: number
  promise: Promise<Buffer | Error>
}

/**
 * Fetches a Telegram file: a pool of readers, each on its own connection to the file's data
 * center, claiming pending blocks and keeping its connection full — the next chunk request
 * goes out before the current one is written. Chunks land at their own offsets in the staging
 * file, the same shape the HTTP transfer writes, so pause/resume, progress and the block grid
 * all work unchanged. Telegram is reached however the OS routes, so a reader's bytes are
 * attributed to whichever network was first-enabled when it claimed its block.
 */
export class TelegramTransfer implements Transfer {
  private workers = new Map<number, Promise<void>>()
  private readers = new Map<number, ReaderRuntime>()
  private readerIds = 0
  private stopped = false
  /** The file source (a promise: it may need a round trip to Telegram to find the file). */
  private sourcePromise: Promise<TelegramFileSource> | undefined
  /** Until when Telegram asked every connection to slow down (see asOutcome). */
  private rateLimitedUntil = 0
  /** The biggest chunk Telegram will answer for this file right now. It varies by region of
   * the file (measured: 512 KiB fine at one offset, capped at 64 KiB a megabyte later), so it
   * starts at the full chunk and halves on LIMIT_INVALID (see asOutcome). */
  private maxChunkBytes = FILE_CHUNK_BYTES
  /** When the cap last came down: concurrent failures share one halving (see asOutcome). */
  private lastHalveAt = 0
  /** How many times the file was re-located over stale references. */
  private refreshes = 0
  /** See MAX_DEAD_READERS. */
  private deadReaders = 0
  /** The reader cap last reconciled with: only a lowered cap retires readers, never
   * the pool naturally shrinking as blocks complete near a file's end. */
  private lastReaderCap: number | undefined
  /** Which reader claimed each block, by block index: a retired reader handing its block
   * back must not un-claim the replacement reader that took it over. */
  private blockOwners = new Map<number, number>()
  /** Stall watchdog (see TELEGRAM_STALL_TIMEOUT_MS): when bytes last landed, how many
   * there were then, and how many recoveries since have landed nothing. */
  private lastProgressAt: number | undefined
  private lastProgressBytes = 0
  private stallRecoveries = 0
  /** A stall/reset/resume recovery is disposing the old source: reconcile
   * must not start replacement readers until that disposal has finished. */
  private recovering = false
  /** The one disposal in flight; a reset during a recovery joins it instead
   * of starting a second disposal that reconciles over the first. */
  private disposalFlight: Promise<void> | undefined

  constructor(
    private readonly runtime: TelegramTransferTarget,
    private readonly host: TransferHost,
    private readonly makeSource: () => Promise<TelegramFileSource> | TelegramFileSource,
    private readonly options: TelegramTransferOptions = {}
  ) {}

  private source(): Promise<TelegramFileSource> {
    if (!this.sourcePromise) {
      const promise = Promise.resolve(this.makeSource())
      this.sourcePromise = promise
      // A source that failed to open must not poison every later reader with the same
      // rejection: forget it, so the next reader locates the file again from scratch.
      promise.catch(() => {
        if (this.sourcePromise === promise) this.sourcePromise = undefined
      })
    }
    return this.sourcePromise
  }

  /** Closes the source's connections and forgets it, so the next run builds a fresh one
   * (whose message lookup also refreshes a stale file reference). With
   * `dropConnections`, the underlying sender pool is dropped and its
   * disconnects awaited — a stall recovery's fresh start. */
  private async disposeSource(dropConnections = false): Promise<void> {
    const promise = this.sourcePromise
    this.sourcePromise = undefined
    if (!promise) return
    try {
      const source = await promise
      await source.dispose()
      if (dropConnections) await source.dropConnections?.()
    } catch {
      // Best-effort: the source may itself have failed to open.
    }
  }

  /** Retires the readers, disposes the source (dropping its connections),
   * and only then reconciles replacements in — the old pool finishes closing
   * before the new one starts minting senders beside it. */
  private recover(dropConnections = true): void {
    this.retireReaders()
    void this.startDisposal(dropConnections)
  }

  private startDisposal(dropConnections: boolean): Promise<void> {
    if (this.disposalFlight) return this.disposalFlight
    this.recovering = true
    this.disposalFlight = this.disposeSource(dropConnections).finally(() => {
      this.disposalFlight = undefined
      this.recovering = false
      if (!this.stopped && this.runtime.state.status === 'downloading') this.reconcile()
      this.host.scheduleUpdate()
    })
    return this.disposalFlight
  }

  reconcile(): void {
    if (this.stopped || this.recovering) return
    const { state } = this.runtime
    // A photo's size is unknown, so its one block runs sequentially; everything else splits
    // across the pool.
    const incomplete = state.blocks.filter((block) => block.status !== 'completed').length
    const chosen = this.host.telegramReaderCount?.()
    const desired = telegramReaderPoolSize(
      chosen,
      incomplete,
      photoDownload(this.runtime.requestPayload)
    )
    const cap = photoDownload(this.runtime.requestPayload)
      ? 1
      : (chosen ?? DEFAULT_TELEGRAM_READER_COUNT)
    const lowered = this.lastReaderCap !== undefined && cap < this.lastReaderCap
    this.lastReaderCap = cap
    // The count was lowered in Settings: retire the extras. Their blocks go back to
    // the pool with what they already wrote kept, so nothing is lost.
    if (lowered && this.readers.size > desired) {
      const stateById = new Map(state.readers.map((reader) => [reader.id, reader]))
      const extras = [...this.readers.values()]
        .sort((a, b) => {
          const aBusy = stateById.get(a.id)?.currentBlockIndex !== undefined
          const bBusy = stateById.get(b.id)?.currentBlockIndex !== undefined
          return Number(aBusy) - Number(bBusy) || b.id - a.id
        })
        .slice(0, this.readers.size - desired)
      for (const extra of extras) extra.controller.abort()
    }
    while (this.workers.size < desired && this.readers.size < desired) {
      this.addReader()
    }
  }

  tick(now: number): void {
    // The manager's reconcile runs from here each tick as it does for HTTP, so a network
    // turned off, a limit reached or a schedule window closing is noticed mid-run.
    this.host.reconcile()
    this.watchForStall(now)
  }

  /** A download that should be moving but has written no byte for the stall threshold is
   * hung somewhere no error reaches: every reader is retired (its claimed blocks handed
   * back with their progress kept), the source and its connections are dropped, and a
   * fresh pool starts — what Pause/Resume did by hand, without losing a block. Paused,
   * all-networks-off and rate-limit waits are not stalls: the clock restarts for them.
   * Any byte landing resets the recovery count; fruitless recoveries back off and are
   * capped, after which the download fails resumable saying it stalled. */
  private watchForStall(now: number): void {
    const { state } = this.runtime
    if (this.lastProgressAt === undefined) {
      this.lastProgressAt = now
      this.lastProgressBytes = state.bytesDownloaded
      return
    }
    const shouldMove =
      !this.stopped &&
      state.status === 'downloading' &&
      this.runtime.blocks.some((block) => block.status !== 'completed') &&
      state.networks.some((network) => network.enabled) &&
      this.rateLimitedUntil <= now
    if (!shouldMove) {
      this.lastProgressAt = now
      this.lastProgressBytes = state.bytesDownloaded
      return
    }
    if (state.bytesDownloaded !== this.lastProgressBytes) {
      this.lastProgressAt = now
      this.lastProgressBytes = state.bytesDownloaded
      this.stallRecoveries = 0
      return
    }
    const base = this.options.stallTimeoutMs ?? TELEGRAM_STALL_TIMEOUT_MS
    const cap = this.options.maxStallTimeoutMs ?? MAX_STALL_TIMEOUT_MS
    const threshold = Math.min(base * 2 ** this.stallRecoveries, Math.max(base, cap))
    if (now - this.lastProgressAt < threshold) return
    const maxRecoveries = this.options.maxStallRecoveries ?? MAX_STALL_RECOVERIES
    if (this.stallRecoveries >= maxRecoveries) {
      this.stopped = true
      this.retireReaders()
      void this.disposeSource()
      const error = new Error(
        'Telegram download stalled: no progress after repeated connection rebuilds — resume to try again.'
      )
      this.host.failDownload(error.message, false, error)
      this.host.scheduleUpdate()
      return
    }
    this.stallRecoveries += 1
    this.lastProgressAt = now
    this.recover()
    this.host.scheduleUpdate()
  }

  /** Retires readers now, even ones hung in a wait their abort signal can't reach (a
   * source opening, a refresh, a disk write): their blocks go back to the pool with the
   * bytes already written kept, and replacements claim them. A retired reader that later
   * wakes finds its controller aborted and its blocks no longer its own, so it neither
   * claims new work nor un-claims its replacement's block. */
  private retireReaders(): void {
    const { state } = this.runtime
    for (const self of [...this.readers.values()]) {
      this.readers.delete(self.id)
      this.workers.delete(self.id)
      const index = state.readers.findIndex((reader) => reader.id === self.id)
      if (index >= 0) state.readers.splice(index, 1)
      for (const [blockIndex, owner] of [...this.blockOwners]) {
        if (owner !== self.id) continue
        this.blockOwners.delete(blockIndex)
        const block = this.runtime.blocks.find((entry) => entry.index === blockIndex)
        if (block && block.status === 'downloading') block.status = 'pending'
      }
      self.controller.abort()
    }
  }

  running(): Iterable<Promise<void>> {
    return this.workers.values()
  }

  abort(): void {
    this.stopped = true
    for (const reader of this.readers.values()) reader.controller.abort()
    void this.disposeSource()
  }

  reset(): void {
    // A new run starts its pool over: fresh connections and a fresh message lookup; blocks
    // keep what they have on disk.
    for (const reader of this.readers.values()) reader.controller.abort()
    this.readers.clear()
    this.workers.clear()
    this.stopped = false
    this.rateLimitedUntil = 0
    this.maxChunkBytes = FILE_CHUNK_BYTES
    this.lastHalveAt = 0
    this.refreshes = 0
    this.deadReaders = 0
    this.lastReaderCap = undefined
    this.blockOwners.clear()
    this.lastProgressAt = undefined
    this.stallRecoveries = 0
    // Fresh connections, but the old pool finishes closing first — joining
    // a recovery's disposal if one is already running.
    void this.startDisposal(true)
  }

  wake(pick: (networkId: string) => boolean): void {
    // A network switched off in Settings: its readers stop now instead of landing one
    // more chunk through it. Each is replaced on an enabled network by the reconcile in
    // addReader's finally, and its block goes back with its progress kept.
    const stateById = new Map(this.runtime.state.readers.map((reader) => [reader.id, reader]))
    for (const reader of this.readers.values()) {
      const interfaceId = stateById.get(reader.id)?.interfaceId
      if (interfaceId && pick(interfaceId)) reader.controller.abort()
    }
  }

  systemResumed(): void {
    // The sockets under the session are likely dead, though nothing says so until a request
    // fails; dropping the in-flight ones makes that happen now rather than after a stall.
    // Their blocks go back too, or the replacements would wait on blocks nobody holds.
    this.stopped = false
    this.lastProgressAt = undefined
    this.stallRecoveries = 0
    this.recover()
  }

  private addReader(): void {
    const { state } = this.runtime
    const controller = new AbortController()
    const reader: TelegramReaderState = {
      id: ++this.readerIds,
      interfaceId: this.leastLoadedNetwork()?.id ?? '',
      bytesDownloaded: 0,
      speedBytesPerSec: 0,
      status: 'pending'
    }
    state.readers.push(reader)
    this.runtime.meters.prime(reader.id, reader.interfaceId)
    state.peakReaders = Math.max(state.peakReaders, state.readers.length)
    const self: ReaderRuntime = {
      id: reader.id,
      controller,
      wait: AbortSignal.any([controller.signal, this.runtime.stop.signal]),
      failures: 0,
      // Ramp-up: readers added together (a resume, a stall rebuild) start their
      // first requests staggered instead of all at once. Each first request also
      // builds a fresh bound connection — TCP, MTProto handshake, authorization
      // export — and eight of those in the same instant over fragile tunnels
      // saturated the links and took the whole laptop's connection down with
      // them. 400 ms apart, the pool is fully up in a few seconds.
      startDelayMs: this.readers.size * 400
    }
    this.readers.set(reader.id, self)
    this.workers.set(
      reader.id,
      this.runReader(reader, self).finally(() => {
        this.workers.delete(reader.id)
        this.readers.delete(reader.id)
        const index = state.readers.indexOf(reader)
        if (index >= 0) state.readers.splice(index, 1)
        if (this.workers.size === 0) void this.disposeSource()
        this.host.scheduleUpdate()
        // A reader that gave up on a dropped connection leaves its block behind: replace
        // it (a fresh connection) while the download still runs.
        if (!this.stopped && state.status === 'downloading') this.reconcile()
      })
    )
  }

  /** The enabled network with the fewest readers on it — where a new reader, or one whose
   * network was turned off, goes. Ties keep the networks' own order. */
  private leastLoadedNetwork(except?: TelegramReaderState): TelegramDownloadNetwork | undefined {
    const { state } = this.runtime
    let best: TelegramDownloadNetwork | undefined
    let bestLoad = Infinity
    for (const network of state.networks) {
      if (!network.enabled) continue
      const load = state.readers.filter(
        (reader) => reader !== except && reader.interfaceId === network.id
      ).length
      if (load < bestLoad) {
        best = network
        bestLoad = load
      }
    }
    return best
  }

  private networkOf(reader: TelegramReaderState): TelegramDownloadNetwork | undefined {
    const { state } = this.runtime
    return (
      state.networks.find((entry) => entry.id === reader.interfaceId && entry.enabled) ??
      this.leastLoadedNetwork(reader)
    )
  }

  /** Claims the first pending block for `reader`, synchronously — no other reader can take
   * it between the find and here. */
  private claimBlock(reader: TelegramReaderState, self: ReaderRuntime): HttpBlockState | undefined {
    const block = this.runtime.blocks.find((entry) => entry.status === 'pending')
    if (!block) return undefined
    block.status = 'downloading'
    this.blockOwners.set(block.index, self.id)
    reader.interfaceId = this.networkOf(reader)?.id ?? reader.interfaceId
    block.interfaceId = reader.interfaceId
    reader.currentBlockIndex = block.index
    reader.status = 'downloading'
    this.host.scheduleUpdate()
    return block
  }

  private async runReader(reader: TelegramReaderState, self: ReaderRuntime): Promise<void> {
    const { state } = this.runtime
    if (self.startDelayMs > 0) await delay(self.startDelayMs, self.wait)
    let source: TelegramFileSource
    try {
      source = await this.source()
    } catch (cause) {
      this.host.failDownload(describeError(cause), false, cause)
      reader.status = 'cancelled'
      return
    }

    while (state.status === 'downloading' && !self.controller.signal.aborted) {
      // Telegram asked everyone to slow down: every reader waits out the remainder.
      const rateWaitMs = this.rateLimitedUntil - Date.now()
      if (rateWaitMs > 0) {
        reader.status = 'retrying'
        await delay(rateWaitMs, self.wait)
        if ((this.runtime.state.status as DownloadStatus) !== 'downloading') break
        continue
      }
      if (!this.networkOf(reader)) {
        // No network is enabled right now: the manager pauses the download for this (see
        // reconcile), and the reader waits rather than spins.
        reader.status = 'pending'
        await delay(250, self.wait)
        continue
      }

      const block = this.claimBlock(reader, self)
      if (!block) {
        if (this.runtime.blocks.some((entry) => entry.status === 'downloading')) {
          // Stay available: a block in flight may be handed back by its reader failing.
          reader.status = 'pending'
          await delay(250, self.wait)
          continue
        }
        reader.status = 'completed'
        reader.currentBlockIndex = undefined
        break
      }

      const outcome = await this.runBlockStreamed(reader, self, block, source)
      if (outcome.type === 'completed') {
        self.failures = 0
        continue
      }
      if (outcome.type === 'stopped') {
        reader.status = (state.status as DownloadStatus) === 'paused' ? 'paused' : 'cancelled'
        reader.currentBlockIndex = undefined
        break
      }
      if (outcome.type === 'retry') {
        reader.status = 'retrying'
        this.host.scheduleUpdate()
        await delay(outcome.waitMs, self.wait)
        if ((this.runtime.state.status as DownloadStatus) !== 'downloading') {
          reader.status =
            (this.runtime.state.status as DownloadStatus) === 'paused' ? 'paused' : 'cancelled'
          reader.currentBlockIndex = undefined
          break
        }
        continue
      }
      // give-up: this reader's connection is done. Unless the failure is fatal (signed
      // out, file gone, a long rate limit), the download only fails once readers keep
      // dying with no chunk landing in between — until then this reader is replaced.
      if (!outcome.fatal && this.workers.size > 1 && this.deadReaders < MAX_DEAD_READERS) {
        this.deadReaders += 1
        reader.status = 'cancelled'
        reader.currentBlockIndex = undefined
        break
      }
      this.host.failDownload(describeError(outcome.error), false, outcome.error)
      reader.status = 'cancelled'
      reader.currentBlockIndex = undefined
      break
    }
  }

  /** Returns a block to the pool, keeping what was written of it. Only its owner may:
   * a retired reader waking late must not un-claim its replacement's block. */
  private handBack(block: HttpBlockState, self: ReaderRuntime): void {
    const owner = this.blockOwners.get(block.index)
    if (owner !== undefined && owner !== self.id) return
    this.blockOwners.delete(block.index)
    if (block.status === 'downloading') block.status = 'pending'
  }

  private completeBlock(block: HttpBlockState): void {
    this.blockOwners.delete(block.index)
    block.status = 'completed'
  }

  /** The request size for a chunk at `offset` within `block`: 1 MiB mid-file, over-asked up
   * to the 4096 alignment for a tail smaller than that (the answer is sliced down). */
  private chunkSize(block: HttpBlockState, offset: number): number {
    const end = block.rangeEnd === null ? Number.MAX_SAFE_INTEGER : block.rangeEnd + 1
    const request = Math.min(this.maxChunkBytes, end - offset)
    const aligned = Math.floor(request / 4096) * 4096
    return aligned > 0 ? aligned : 4096
  }

  /**
   * Fetches `firstBlock` with its connection kept full: the moment a chunk lands, the next
   * request goes out — for the same block when it runs long, else for the next pending
   * block, claimed then — and only then is the landed chunk written. The round trip of the
   * next chunk thus hides behind this one's disk write. All blocks this stream claims are
   * this function's to hand back when it stops early.
   */
  private async runBlockStreamed(
    reader: TelegramReaderState,
    self: ReaderRuntime,
    firstBlock: HttpBlockState,
    source: TelegramFileSource
  ): Promise<BlockOutcome> {
    const { state, meters } = this.runtime
    const endOf = (block: HttpBlockState): number =>
      block.rangeEnd === null ? Number.MAX_SAFE_INTEGER : block.rangeEnd + 1

    const fire = (block: HttpBlockState, offset: number): Prefetch => {
      // Re-checked per chunk: a network turned off mid-block moves the reader (and its
      // next chunk) to the least-loaded enabled one instead of stranding it.
      const network = this.networkOf(reader)
      if (network) reader.interfaceId = network.id
      const networkId = reader.interfaceId
      block.interfaceId = networkId
      const limit = this.chunkSize(block, offset)
      return {
        block,
        offset,
        networkId,
        limit,
        promise: source
          .request(offset, limit, self.controller.signal, networkId || undefined)
          .catch((error: unknown) => (error instanceof Error ? error : new Error(String(error))))
      }
    }

    let prefetch: Prefetch = fire(firstBlock, firstBlock.rangeStart + firstBlock.bytesDownloaded)

    while (true) {
      const { block, offset, networkId } = prefetch
      const settled = await prefetch.promise
      if (settled instanceof Error) {
        this.handBack(block, self)
        if (self.controller.signal.aborted || (state.status as DownloadStatus) !== 'downloading') {
          return { type: 'stopped' }
        }
        const code = (settled as { errorMessage?: string }).errorMessage ?? settled.message ?? ''
        if (/OFFSET_INVALID/.test(code) && block.rangeEnd === null && offset > block.rangeStart) {
          // A photo whose bytes are already all here: the request past its end (or at
          // its unaligned end, where a resumed photo's frontier sits) is answered with
          // OFFSET_INVALID, not an empty chunk. The offset is the file's size.
          state.totalBytes = offset
          advanceBlock(block, networkId, offset - block.rangeStart)
          this.completeBlock(block)
          recomputeAggregates(state, this.runtime.blocks)
          this.host.scheduleUpdate()
          return { type: 'completed' }
        }
        if (/FILE_REFERENCE/.test(code) && this.refreshes < MAX_REFERENCE_REFRESHES) {
          // The file's reference expired — Telegram's do, within a day: find the file again
          // and take the block at the fresh reference.
          this.refreshes += 1
          await source.refresh()
          return { type: 'retry', waitMs: 50 }
        }
        return this.asOutcome(self, settled)
      }
      if (settled.length === 0) {
        if (block.rangeEnd !== null) {
          this.handBack(block, self)
          return {
            type: 'give-up',
            error: new Error('Telegram closed this file early — resume to try again.')
          }
        }
        // The end of the photo: its size is known now, and the block with it.
        state.totalBytes = offset
        advanceBlock(block, networkId, offset - block.rangeStart)
        this.completeBlock(block)
        recomputeAggregates(state, this.runtime.blocks)
        this.host.scheduleUpdate()
        return { type: 'completed' }
      }

      const remaining = endOf(block) - offset
      const usable = Math.min(settled.length, remaining)
      const nextOffset = offset + usable
      // An unknown-size file (a photo) ends with a short answer: asking for the next
      // chunk at that unaligned offset is OFFSET_INVALID, so a short answer is the end,
      // not a chunk to continue from. (GramJS reads it the same way.)
      const atEnd = block.rangeEnd === null && settled.length < prefetch.limit
      const blockFinished = atEnd || nextOffset >= endOf(block)

      // Claim and fire the next chunk before writing this one.
      let next: Prefetch | undefined
      if ((state.status as DownloadStatus) === 'downloading' && !self.controller.signal.aborted) {
        if (!blockFinished) {
          next = fire(block, nextOffset)
        } else if (!atEnd) {
          const claimed = this.claimBlock(reader, self)
          if (claimed) next = fire(claimed, claimed.rangeStart + claimed.bytesDownloaded)
        }
      }

      try {
        await delay(this.host.limits.take(networkId, usable), self.controller.signal)
        await this.write(offset, settled.subarray(0, usable))
      } catch (error) {
        this.handBack(block, self)
        if (next && next.block !== block) this.handBack(next.block, self)
        if (self.controller.signal.aborted || (state.status as DownloadStatus) !== 'downloading') {
          // Retired, paused or network-switched while waiting to write: not a failure.
          return { type: 'stopped' }
        }
        // The write side (a full disk, a dropped drive) isn't Telegram's doing: end the
        // download with what it says, keeping the download resumable. Cancelling this
        // reader also cancels its prefetched chunk instead of awaiting it.
        self.controller.abort()
        this.host.failDownload(describeError(error), false, error)
        return { type: 'stopped' }
      }

      const gained = advanceBlock(block, networkId, nextOffset - block.rangeStart)
      if (gained > 0) {
        // Bytes are flowing again: earlier failures on this reader, and readers lost
        // before them, no longer count toward giving up.
        self.failures = 0
        this.deadReaders = 0
        state.bytesDownloaded += gained
        reader.bytesDownloaded += gained
        meters.add(reader.id, networkId, gained)
      }
      if (blockFinished && block.rangeEnd !== null) {
        advanceBlock(block, networkId, block.rangeEnd - block.rangeStart + 1)
        this.completeBlock(block)
        recomputeAggregates(state, this.runtime.blocks)
      }
      if (atEnd) {
        // The photo's size is known now that its last, short chunk is written.
        state.totalBytes = nextOffset
        this.completeBlock(block)
        recomputeAggregates(state, this.runtime.blocks)
      }
      this.host.scheduleUpdate()
      if (atEnd) return { type: 'completed' }

      if (next) {
        prefetch = next
        continue
      }
      if (blockFinished) return { type: 'completed' }
      if (self.controller.signal.aborted || (state.status as DownloadStatus) !== 'downloading') {
        this.handBack(block, self)
        return { type: 'stopped' }
      }
      // Nothing more to claim (the download may be ending) — the unfinished block is this
      // reader's still, so its next chunk goes out now rather than never.
      prefetch = fire(block, nextOffset)
    }
  }

  /** Reads failure kinds the transfer acts on: a rate limit becomes a wait every reader
   * shares, auth and missing files end the download, the rest retry on this reader. */
  private asOutcome(self: ReaderRuntime, error: unknown): BlockOutcome {
    const code =
      (error as { errorMessage?: string } | null)?.errorMessage ??
      (error instanceof Error ? error.message : String(error))
    if (/LIMIT_INVALID/.test(code) && this.maxChunkBytes > 4096) {
      // Telegram caps how big a single request may be, per region of the file: halve and
      // take the block again at a size it will answer. One halving per short window — every
      // reader failing on the same oversized wave must not multiply the cap down to the floor.
      const now = Date.now()
      if (now - this.lastHalveAt > 500) {
        this.lastHalveAt = now
        this.maxChunkBytes = Math.max(4096, this.maxChunkBytes >> 1)
      }
      return { type: 'retry', waitMs: 50 }
    }
    if (error instanceof TelegramFileError) {
      if (error.kind === 'rate') {
        const waitMs = (error.waitSeconds ?? 1) * 1000
        if (waitMs > RATE_WAIT_MAX_MS) return { type: 'give-up', error, fatal: true }
        this.rateLimitedUntil = Math.max(this.rateLimitedUntil, Date.now() + waitMs)
        return { type: 'retry', waitMs }
      }
      if (error.kind === 'auth' || error.kind === 'missing') {
        return { type: 'give-up', error, fatal: true }
      }
    }
    // A connection or server failure: back off and take the block again. Progress made resets
    // the count, as the HTTP transfer's does.
    self.failures += 1
    if (self.failures > MAX_RETRIES) return { type: 'give-up', error }
    return { type: 'retry', waitMs: telegramRetryWaitMs(self.failures) }
  }

  private write(offset: number, buffer: Buffer): Promise<void> {
    return new Promise((resolve, reject) => {
      const writer = this.runtime.file.writer(offset)
      writer.on('error', reject)
      writer.end(buffer, () => {
        writer.off('error', reject)
        resolve()
      })
    })
  }
}

/** A download of a photo, whose byte size Telegram doesn't say ahead of time: one reader runs
 * it to the end, and the size is known once the last chunk lands. */
export function photoDownload(request: StartTelegramDownloadRequest): boolean {
  return request.mediaType === 'photo'
}

/** How long a reader waits before taking a block again after `failures` failures in a
 * row: doubling from a second, capped, with jitter so readers that fell together don't
 * all reconnect in the same instant. */
export function telegramRetryWaitMs(failures: number): number {
  const exact = Math.min(RETRY_BASE_MS * 2 ** Math.max(0, failures - 1), RETRY_MAX_MS)
  return exact * (0.8 + 0.4 * Math.random())
}
