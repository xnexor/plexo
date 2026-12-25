/**
 * The shared pool of file-DC sender connections, one pool per data center for
 * the whole service — not one per download. Before an earlier build every file source
 * built its own pool and minted fresh per-DC auth keys for every file, stall
 * rebuild and sender replacement; a creation abandoned by its guard (abort or
 * timeout) also leaked an authorized sender nobody ever disconnected. This
 * pool bounds the total at the chosen reader count, registers a creation
 * before awaiting it so concurrent readers cannot overshoot the cap, and
 * disconnects a sender whose creation settles after its guard gave up.
 *
 * A sender another download is still using is never disconnected under it:
 * eviction and drops mark it retiring and it closes when its last chunk
 * releases it. Retiring senders still count toward the cap while they close,
 * so replacements cannot overshoot the socket count during churn.
 *
 * an earlier build: a transient network failure no longer evicts a sender on the
 * spot. GramJS senders auto-reconnect with the same auth key and resend
 * pending requests; disconnecting one for a tunnel drop fought that and
 * minted a replacement (connect + authorization export/import) per reader
 * per drop — dozens of creations in minutes on 2026-12-21. A sender now
 * retires only after several consecutive transient failures with no chunk
 * landing in between. Creations are also gated (few at a time per DC) and
 * cool down with backoff after a failed creation, so a flapping tunnel is
 * probed calmly instead of stormed by every reader at once.
 *
 * Kept free of GramJS so the e2e suite can drive it with fake senders.
 */

export interface PoolSender {
  disconnect(): Promise<void>
}

export interface SenderPoolEntry<S extends PoolSender> {
  sender: S
  /** False for a borrowed sender (the client's own shared one): the pool may
   * forget it but must never disconnect it. */
  owned: boolean
  dcId: number
  load: number
  /** Consecutive transient chunk failures with no success between them. */
  failures: number
  retiring: boolean
  disconnectStarted: boolean
}

export type SenderPoolEvent =
  | { type: 'created'; dcId: number; poolSize: number }
  | { type: 'abandoned'; dcId: number; poolSize: number }
  | { type: 'disconnected'; dcId: number; poolSize: number }
  | { type: 'dropped'; dcId: number | undefined; count: number }

const DISCONNECT_TIMEOUT_MS = 5_000

export interface SenderPoolOptions {
  /** Creations allowed in flight at once, per DC. */
  maxConcurrentCreations?: number
  /** First creation-failure cooldown; doubles per consecutive failure. */
  createBackoffBaseMs?: number
  createBackoffMaxMs?: number
  /** Consecutive transient failures before a sender retires. */
  maxTransientFailures?: number
  now?: () => number
  sleep?: (ms: number) => Promise<void>
}

/** How a chunk that held a sender ended, as release() acts on it. */
export type SenderOutcome = 'ok' | 'transient' | 'evict' | 'neutral'

export class SenderPool<S extends PoolSender> {
  private entries: Array<SenderPoolEntry<S>> = []
  /** Creations in flight, per DC. They count toward the cap from the moment
   * they start, so eight readers arriving together build at most `cap`. */
  private pending = new Map<number, number>()
  /** Drops in flight, so a concurrent drop of the same DC awaits the same
   * disconnects instead of returning while the old pool is still closing. */
  private dropFlights = new Map<string, Promise<void>>()
  /** Creations actually connecting right now, per DC (the gate), and the
   * FIFO of creations waiting for a gate slot. */
  private creating = new Map<number, number>()
  private createWaiters = new Map<
    number,
    Array<{ resolve: () => void; reject: (error: unknown) => void }>
  >()
  /** Creation failures per DC: count and when the next creation may start. */
  private createFailures = new Map<number, { count: number; nextAt: number }>()
  private readonly maxConcurrentCreations: number
  private readonly createBackoffBaseMs: number
  private readonly createBackoffMaxMs: number
  private readonly maxTransientFailures: number
  private readonly now: () => number
  private readonly sleep: (ms: number) => Promise<void>

  constructor(
    private readonly cap: () => number,
    private readonly onEvent?: (event: SenderPoolEvent) => void,
    options: SenderPoolOptions = {}
  ) {
    this.maxConcurrentCreations = Math.max(1, options.maxConcurrentCreations ?? 2)
    this.createBackoffBaseMs = options.createBackoffBaseMs ?? 1_000
    this.createBackoffMaxMs = options.createBackoffMaxMs ?? 15_000
    this.maxTransientFailures = Math.max(1, options.maxTransientFailures ?? 3)
    this.now = options.now ?? Date.now
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
  }

  size(dcId?: number): number {
    return dcId === undefined
      ? this.entries.length
      : this.entries.filter((entry) => entry.dcId === dcId).length
  }

  /**
   * A sender for `dcId` with its load already counted; the caller releases it
   * with release(). An idle sender is reused; a new one is built only while
   * the DC is under the cap, otherwise the least-loaded sender is shared.
   * If `guard` aborts while a creation is in flight, the caller fails at once
   * and the sender, when it eventually connects, is disconnected instead of
   * leaking — it never enters the pool.
   */
  async acquire(
    dcId: number,
    guard: AbortSignal,
    create: () => Promise<{ sender: S; owned: boolean }>
  ): Promise<SenderPoolEntry<S>> {
    if (guard.aborted) throw guard.reason ?? new Error('Aborted')
    const live = this.entries.filter((entry) => entry.dcId === dcId && !entry.retiring)
    let entry = live
      .filter((candidate) => candidate.load === 0)
      .sort((a, b) => a.failures - b.failures)[0]
    if (!entry) {
      // Retiring senders still count: their sockets are closing, not closed.
      const total = this.size(dcId) + (this.pending.get(dcId) ?? 0)
      if (total < Math.max(1, this.cap())) {
        entry = await this.createEntry(dcId, guard, create)
      } else {
        // At the cap: share the least-loaded sender rather than minting
        // another key. With nothing live, wait for a pending creation or a
        // retiring sender's close to free a slot.
        entry =
          live.sort((a, b) => a.load - b.load)[0] ?? (await this.waitForEntry(dcId, guard, create))
      }
    }
    entry.load += 1
    return entry
  }

  private async waitForEntry(
    dcId: number,
    guard: AbortSignal,
    create: () => Promise<{ sender: S; owned: boolean }>
  ): Promise<SenderPoolEntry<S>> {
    for (;;) {
      if (guard.aborted) throw guard.reason ?? new Error('Aborted')
      const live = this.entries.filter((entry) => entry.dcId === dcId && !entry.retiring)
      if (live.length > 0) return live.sort((a, b) => a.load - b.load)[0]
      const total = this.size(dcId) + (this.pending.get(dcId) ?? 0)
      if (total < Math.max(1, this.cap())) {
        // A slot freed (a creation failed, a retiring sender closed).
        return this.createEntry(dcId, guard, create)
      }
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
  }

  private async createEntry(
    dcId: number,
    guard: AbortSignal,
    create: () => Promise<{ sender: S; owned: boolean }>
  ): Promise<SenderPoolEntry<S>> {
    if (guard.aborted) throw guard.reason ?? new Error('Aborted')
    this.pending.set(dcId, (this.pending.get(dcId) ?? 0) + 1)
    // The gate and the failure cooldown run inside the pending slot: this
    // creation counts toward the cap while it waits its turn, and a guard
    // abort while waiting starts nothing (no abandoned sender). Deferred so
    // a synchronous throw in create() is a rejection, not a leaked slot.
    let creationStarted = false
    const creation = (async (): Promise<{ sender: S; owned: boolean }> => {
      const releaseSlot = await this.creationSlot(dcId, guard)
      try {
        await this.awaitCooldown(dcId, guard)
        creationStarted = true
        const created = await Promise.resolve().then(create)
        this.createFailures.delete(dcId)
        return created
      } catch (error) {
        // Only a creation that actually ran and failed cools the DC down;
        // a guard abort while waiting for the gate/cooldown never ran.
        if (!guard.aborted) {
          const count = (this.createFailures.get(dcId)?.count ?? 0) + 1
          const wait = Math.min(
            this.createBackoffBaseMs * 2 ** (count - 1),
            this.createBackoffMaxMs
          )
          this.createFailures.set(dcId, { count, nextAt: this.now() + wait })
        }
        throw error
      } finally {
        releaseSlot()
      }
    })()
    // The pending slot is held until the creation itself settles — not until
    // the caller gives up — so abandoned creations still count toward the cap
    // while their sockets are connecting.
    void creation.then(
      () => this.releasePending(dcId),
      () => this.releasePending(dcId)
    )
    try {
      const created = await new Promise<{ sender: S; owned: boolean }>((resolve, reject) => {
        const onAbort = (): void => reject(guard.reason ?? new Error('Aborted'))
        guard.addEventListener('abort', onAbort, { once: true })
        creation.then(
          (value) => {
            guard.removeEventListener('abort', onAbort)
            resolve(value)
          },
          (error: unknown) => {
            guard.removeEventListener('abort', onAbort)
            reject(error instanceof Error ? error : new Error(String(error)))
          }
        )
      })
      // A borrowed fallback is the client's one shared sender: if it is
      // already pooled, share that entry instead of accumulating copies of
      // the same socket that eviction can never fully remove.
      const existing = this.entries.find(
        (entry) => entry.dcId === dcId && !entry.retiring && entry.sender === created.sender
      )
      if (existing) return existing
      const entry: SenderPoolEntry<S> = {
        sender: created.sender,
        owned: created.owned,
        dcId,
        load: 0,
        failures: 0,
        retiring: false,
        disconnectStarted: false
      }
      this.entries.push(entry)
      this.onEvent?.({ type: 'created', dcId, poolSize: this.size(dcId) })
      return entry
    } catch (error) {
      if (guard.aborted && creationStarted) {
        // The guard gave up but the creation is still running: when it
        // settles, disconnect whatever it built. Nothing leaks, and its
        // pending slot holds the cap until it settles.
        void creation.then(
          (created) => {
            this.onEvent?.({ type: 'abandoned', dcId, poolSize: this.size(dcId) })
            if (created.owned) void created.sender.disconnect().catch(() => {})
          },
          () => {
            this.onEvent?.({ type: 'abandoned', dcId, poolSize: this.size(dcId) })
          }
        )
      }
      throw error
    }
  }

  private releasePending(dcId: number): void {
    const left = (this.pending.get(dcId) ?? 1) - 1
    if (left <= 0) this.pending.delete(dcId)
    else this.pending.set(dcId, left)
  }

  /** The caller is done with the entry. `evict` retires the sender at once
   * (a killed auth key): no new chunk takes it, and it disconnects when its
   * last in-flight chunk releases it — never under another download still
   * using it. `transient` (a tunnel drop, a chunk timeout) keeps the sender
   * for GramJS's own reconnect; it retires only after maxTransientFailures
   * in a row. `ok` resets that count; `neutral` (the reader was paused or
   * stopped) changes nothing. `true` still means evict. */
  release(entry: SenderPoolEntry<S>, outcome: SenderOutcome | boolean = 'neutral'): void {
    entry.load = Math.max(0, entry.load - 1)
    const kind = outcome === true ? 'evict' : outcome === false ? 'neutral' : outcome
    if (kind === 'ok') entry.failures = 0
    if (kind === 'transient') {
      entry.failures += 1
      if (entry.failures >= this.maxTransientFailures) entry.retiring = true
    }
    if (kind === 'evict') entry.retiring = true
    if (entry.retiring && entry.load === 0) {
      void this.disconnect(entry)
    }
  }

  /** Waits for one of the DC's creation slots; the returned function frees
   * it for the next waiter. A guard abort while queued removes the waiter
   * and starts nothing. */
  private async creationSlot(dcId: number, guard: AbortSignal): Promise<() => void> {
    if (guard.aborted) throw guard.reason ?? new Error('Aborted')
    const running = this.creating.get(dcId) ?? 0
    if (running >= this.maxConcurrentCreations) {
      await new Promise<void>((resolve, reject) => {
        const waiter = { resolve, reject }
        const queue = this.createWaiters.get(dcId) ?? []
        queue.push(waiter)
        this.createWaiters.set(dcId, queue)
        guard.addEventListener(
          'abort',
          () => {
            const at = queue.indexOf(waiter)
            if (at >= 0) {
              queue.splice(at, 1)
              reject(guard.reason ?? new Error('Aborted'))
            }
          },
          { once: true }
        )
      })
      // Woken with the slot already counted for us (see the release below).
    } else {
      this.creating.set(dcId, running + 1)
    }
    let freed = false
    return () => {
      if (freed) return
      freed = true
      const queue = this.createWaiters.get(dcId) ?? []
      const next = queue.shift()
      if (next) {
        // Hand the slot straight over; the count stays where it is.
        next.resolve()
      } else {
        const left = (this.creating.get(dcId) ?? 1) - 1
        if (left <= 0) this.creating.delete(dcId)
        else this.creating.set(dcId, left)
      }
    }
  }

  /** Waits out the DC's creation-failure cooldown, abortably. */
  private async awaitCooldown(dcId: number, guard: AbortSignal): Promise<void> {
    for (;;) {
      if (guard.aborted) throw guard.reason ?? new Error('Aborted')
      const wait = (this.createFailures.get(dcId)?.nextAt ?? 0) - this.now()
      if (wait <= 0) return
      await Promise.race([
        this.sleep(wait),
        new Promise<never>((_resolve, reject) => {
          guard.addEventListener('abort', () => reject(guard.reason ?? new Error('Aborted')), {
            once: true
          })
        })
      ])
    }
  }

  /** Retires one entry; awaits its disconnect only when it is idle. */
  async evict(entry: SenderPoolEntry<S>): Promise<void> {
    entry.retiring = true
    if (entry.load === 0) await this.disconnect(entry)
  }

  /** The cap shrank (Settings lowered the reader count): retire the excess,
   * idle senders first, so the pool actually comes down to the new cap. */
  trim(): void {
    const cap = Math.max(1, this.cap())
    const byDc = new Map<number, Array<SenderPoolEntry<S>>>()
    for (const entry of this.entries) {
      if (entry.retiring) continue
      byDc.set(entry.dcId, [...(byDc.get(entry.dcId) ?? []), entry])
    }
    for (const live of byDc.values()) {
      if (live.length <= cap) continue
      const excess = [...live].sort((a, b) => a.load - b.load).slice(0, live.length - cap)
      for (const entry of excess) {
        entry.retiring = true
        if (entry.load === 0) void this.disconnect(entry)
      }
    }
  }

  /**
   * Drops every sender for `dcId` (or all DCs when omitted): entries retire
   * at once so no new chunk takes them, idle owned senders disconnect and
   * those disconnects are awaited (bounded) so a rebuild that follows does
   * not overlap the old pool still closing. Busy senders close when their
   * last chunk releases them — another download's chunks are not killed.
   * A concurrent drop of the same DC awaits the same flight.
   */
  async drop(dcId?: number): Promise<void> {
    const key = dcId === undefined ? 'all' : String(dcId)
    const inFlight = this.dropFlights.get(key)
    if (inFlight) return inFlight
    const flight = (async (): Promise<void> => {
      const doomed = this.entries.filter(
        (entry) => (dcId === undefined || entry.dcId === dcId) && !entry.retiring
      )
      if (doomed.length === 0) return
      for (const entry of doomed) entry.retiring = true
      this.onEvent?.({ type: 'dropped', dcId, count: doomed.length })
      await Promise.all(
        doomed.filter((entry) => entry.load === 0).map((entry) => this.disconnect(entry))
      )
    })()
    this.dropFlights.set(key, flight)
    try {
      await flight
    } finally {
      if (this.dropFlights.get(key) === flight) this.dropFlights.delete(key)
    }
  }

  private async disconnect(entry: SenderPoolEntry<S>): Promise<void> {
    if (entry.disconnectStarted) return
    entry.disconnectStarted = true
    try {
      if (entry.owned) {
        await Promise.race([
          entry.sender.disconnect().catch(() => {}),
          new Promise((resolve) => setTimeout(resolve, DISCONNECT_TIMEOUT_MS))
        ])
        this.onEvent?.({ type: 'disconnected', dcId: entry.dcId, poolSize: this.size(entry.dcId) })
      }
    } finally {
      const at = this.entries.indexOf(entry)
      if (at >= 0) this.entries.splice(at, 1)
    }
  }
}
