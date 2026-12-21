import { expect, test } from '@playwright/test'
import { Writable } from 'node:stream'
import { TelegramTransfer } from '../src/main/download/telegramTransfer'
import { Meter, Meters, type TransferHost } from '../src/main/download/transfer'
import {
  DEFAULT_TELEGRAM_READER_COUNT,
  sanitizeTelegramReaderCount,
  telegramReaderPoolSize,
  type TelegramReaderCount
} from '../src/shared/telegramReaders'
import type {
  HttpBlockState,
  StartTelegramDownloadRequest,
  TelegramDownloadNetwork,
  TelegramDownloadState
} from '../src/shared/types'

test.describe('telegram reader count @smoke', () => {
  test('only 4, 8, 12 and 16 are accepted; anything else falls back to the default', () => {
    expect(sanitizeTelegramReaderCount(4)).toBe(4)
    expect(sanitizeTelegramReaderCount(8)).toBe(8)
    expect(sanitizeTelegramReaderCount(12)).toBe(12)
    expect(sanitizeTelegramReaderCount(16)).toBe(16)
    for (const bad of [0, 7, 9, 32, '12', null, undefined, Number.NaN]) {
      expect(sanitizeTelegramReaderCount(bad)).toBeUndefined()
    }
    expect(DEFAULT_TELEGRAM_READER_COUNT).toBe(12)
    expect(telegramReaderPoolSize(undefined, 100, false)).toBe(12)
    expect(telegramReaderPoolSize(4, 100, false)).toBe(4)
    expect(telegramReaderPoolSize(12, 100, false)).toBe(12)
    expect(telegramReaderPoolSize(16, 5, false)).toBe(5)
    expect(telegramReaderPoolSize(16, 0, false)).toBe(0)
    expect(telegramReaderPoolSize(16, 100, true)).toBe(1)
  })

  test('raising and lowering the count adds and retires readers without losing blocks', async () => {
    let chosen: TelegramReaderCount = 16
    const blocks: HttpBlockState[] = Array.from({ length: 20 }, (_, index) => ({
      kind: 'http',
      index,
      rangeStart: index * 1024,
      rangeEnd: index * 1024 + 1023,
      bytesDownloaded: 0,
      bytesByInterface: {},
      status: 'pending'
    }))
    const state = {
      id: 'readers',
      kind: 'telegram',
      status: 'downloading',
      networks: [
        {
          transfer: 'telegram',
          id: 'singbox_tun',
          label: 'singbox_tun',
          kind: 'other',
          enabled: true,
          status: 'on',
          bytesDownloaded: 0,
          speedBytesPerSec: 0,
          retries: 0
        }
      ],
      readers: [],
      peakReaders: 0,
      blocks,
      totalBlocks: blocks.length,
      blockSizeBytes: 1024,
      bytesDownloaded: 0,
      totalBytes: 20 * 1024
    } as unknown as TelegramDownloadState
    const host = {
      limits: { take: () => 0 },
      downloadsOn: () => 1,
      reconcile: () => transfer.reconcile(),
      failDownload: (message: string) => {
        throw new Error(message)
      },
      failNetwork: () => {},
      scheduleUpdate: () => {},
      telegramReaderCount: () => chosen
    } as unknown as TransferHost
    const transfer = new TelegramTransfer(
      {
        state,
        requestPayload: { kind: 'telegram', mediaType: 'video' } as StartTelegramDownloadRequest,
        stop: new AbortController(),
        file: {} as never,
        blocks,
        meters: new Meters()
      },
      host,
      () => ({
        unknownSize: false,
        // Requests hang until aborted, as a slow Telegram would: readers stay up.
        request: (_offset: number, _limit: number, signal: AbortSignal) =>
          new Promise<Buffer>((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
          }),
        refresh: async () => {},
        dispose: async () => {}
      })
    )

    transfer.reconcile()
    await expect.poll(() => state.readers.length).toBe(16)
    expect(state.peakReaders).toBe(16)

    chosen = 8
    transfer.reconcile()
    await expect.poll(() => state.readers.length).toBe(8)
    // Retired readers handed their blocks back; none was completed or lost.
    expect(blocks.every((block) => block.status !== 'completed')).toBe(true)
    expect(blocks.filter((block) => block.status === 'downloading').length).toBeLessThanOrEqual(8)

    chosen = 12
    transfer.reconcile()
    await expect.poll(() => state.readers.length).toBe(12)

    transfer.abort()
    await Promise.allSettled([...transfer.running()])
  })

  test('four readers spread evenly across two networks', async () => {
    const blocks: HttpBlockState[] = Array.from({ length: 8 }, (_, index) => ({
      kind: 'http',
      index,
      rangeStart: index * 1024,
      rangeEnd: index * 1024 + 1023,
      bytesDownloaded: 0,
      bytesByInterface: {},
      status: 'pending'
    }))
    const network = (id: string): TelegramDownloadNetwork => ({
      transfer: 'telegram' as const,
      id,
      label: id,
      kind: 'other' as const,
      enabled: true,
      status: 'on' as const,
      bytesDownloaded: 0,
      speedBytesPerSec: 0,
      retries: 0
    })
    const state = {
      id: 'readers4',
      kind: 'telegram',
      status: 'downloading',
      networks: [network('singbox_tun2'), network('singbox_tun3')],
      readers: [],
      peakReaders: 0,
      blocks,
      totalBlocks: blocks.length,
      blockSizeBytes: 1024,
      bytesDownloaded: 0,
      totalBytes: 8 * 1024
    } as unknown as TelegramDownloadState
    const host = {
      limits: { take: () => 0 },
      downloadsOn: () => 1,
      reconcile: () => transfer.reconcile(),
      failDownload: (message: string) => {
        throw new Error(message)
      },
      failNetwork: () => {},
      scheduleUpdate: () => {},
      telegramReaderCount: () => 4 as const
    } as unknown as TransferHost
    const transfer = new TelegramTransfer(
      {
        state,
        requestPayload: { kind: 'telegram', mediaType: 'video' } as StartTelegramDownloadRequest,
        stop: new AbortController(),
        file: {} as never,
        blocks,
        meters: new Meters()
      },
      host,
      () => ({
        unknownSize: false,
        request: (_offset: number, _limit: number, signal: AbortSignal) =>
          new Promise<Buffer>((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
          }),
        refresh: async () => {},
        dispose: async () => {}
      })
    )
    transfer.reconcile()
    await expect.poll(() => state.readers.length).toBe(4)
    const perNetwork = state.networks.map(
      (entry) => state.readers.filter((reader) => reader.interfaceId === entry.id).length
    )
    expect(perNetwork).toEqual([2, 2])
    transfer.abort()
    await Promise.allSettled([...transfer.running()])
  })
})

test.describe('speed meter @smoke', () => {
  test('a bursty chunk still reads as speed seconds later, then fades to zero', () => {
    const meter = new Meter()
    expect(meter.read(0)).toBe(0)
    // One 8 MiB burst lands, then nothing: over a high-latency tunnel the next
    // Telegram chunks can be many seconds behind it.
    meter.add(8 * 1024 * 1024)
    expect(meter.read(500)).toBeGreaterThan(0)
    // Five seconds after the burst the old three-second window read 0 B/s here
    // while the download was plainly progressing in bursts.
    expect(meter.read(5_000)).toBeGreaterThan(0)
    expect(meter.read(9_500)).toBeGreaterThan(0)
    // Long after the last byte, it is honestly zero again.
    for (let now = 10_000; now <= 20_000; now += 500) meter.read(now)
    expect(meter.read(20_500)).toBe(0)
  })

  test('a primed meter counts the first chunk instead of swallowing it', () => {
    const meters = new Meters()
    meters.prime(1, 'singbox_tun2')
    meters.add(1, 'singbox_tun2', 1024 * 1024)
    const now = Date.now()
    expect(meters.connections.get(1)?.read(now + 500)).toBeGreaterThan(0)
    expect(meters.networks.get('singbox_tun2')?.read(now + 500)).toBeGreaterThan(0)
  })
})

test.describe('telegram stall watchdog @smoke', () => {
  const BLOCK = 4096

  function harness(
    blocks: HttpBlockState[],
    makeSource: () => {
      unknownSize: boolean
      request: (offset: number, limit: number, signal: AbortSignal) => Promise<Buffer>
      refresh: () => Promise<void>
      dispose: () => Promise<void>
    },
    options = { stallTimeoutMs: 1_000, maxStallTimeoutMs: 4_000, maxStallRecoveries: 6 }
  ): {
    state: TelegramDownloadState
    transfer: TelegramTransfer
    failures: string[]
    written: Map<number, Buffer>
  } {
    const state = {
      id: 'stall',
      kind: 'telegram',
      status: 'downloading',
      networks: [
        {
          transfer: 'telegram',
          id: 'singbox_tun',
          label: 'singbox_tun',
          kind: 'other',
          enabled: true,
          status: 'on',
          bytesDownloaded: 0,
          speedBytesPerSec: 0,
          retries: 0
        }
      ],
      readers: [],
      peakReaders: 0,
      blocks,
      totalBlocks: blocks.length,
      blockSizeBytes: BLOCK,
      bytesDownloaded: blocks.reduce((sum, block) => sum + block.bytesDownloaded, 0),
      totalBytes: blocks.length * BLOCK
    } as unknown as TelegramDownloadState
    const failures: string[] = []
    const written = new Map<number, Buffer>()
    const host = {
      limits: { take: () => 0 },
      downloadsOn: () => 1,
      reconcile: () => transfer.reconcile(),
      failDownload: (message: string) => failures.push(message),
      failNetwork: () => {},
      scheduleUpdate: () => {},
      telegramReaderCount: () => 8
    } as unknown as TransferHost
    const transfer = new TelegramTransfer(
      {
        state,
        requestPayload: { kind: 'telegram', mediaType: 'video' } as StartTelegramDownloadRequest,
        stop: new AbortController(),
        file: {
          writer: (offset: number) =>
            new Writable({
              write(chunk: Buffer, _encoding, callback) {
                written.set(offset, Buffer.from(chunk))
                callback()
              }
            })
        } as never,
        blocks,
        meters: new Meters()
      },
      host,
      makeSource,
      options
    )
    return { state, transfer, failures, written }
  }

  const block = (index: number, status: HttpBlockState['status'], bytes = 0): HttpBlockState => ({
    kind: 'http',
    index,
    rangeStart: index * BLOCK,
    rangeEnd: index * BLOCK + BLOCK - 1,
    bytesDownloaded: bytes,
    bytesByInterface: bytes > 0 ? { singbox_tun: bytes } : {},
    status
  })

  test('a download stuck at zero near its end recovers by itself, keeping its blocks', async () => {
    // The 087.mp4 shape: nine blocks in, the last half in, its one reader hung with no
    // error — the request never settles and ignores its abort signal.
    const blocks = [
      ...Array.from({ length: 9 }, (_, index) => block(index, 'completed', BLOCK)),
      block(9, 'pending', BLOCK / 2)
    ]
    let sources = 0
    const { state, transfer, failures } = harness(blocks, () => {
      sources += 1
      const first = sources === 1
      return {
        unknownSize: false,
        request: (offset: number, limit: number) =>
          first
            ? new Promise<Buffer>(() => {})
            : Promise.resolve(Buffer.alloc(Math.min(limit, blocks.length * BLOCK - offset), 7)),
        refresh: async () => {},
        dispose: async () => {}
      }
    })

    transfer.reconcile()
    await expect.poll(() => blocks[9].status).toBe('downloading')
    transfer.tick(0)
    transfer.tick(999)
    expect(sources).toBe(1)
    transfer.tick(1_000)

    await expect.poll(() => blocks[9].status).toBe('completed')
    expect(sources).toBe(2)
    expect(failures).toEqual([])
    expect(state.bytesDownloaded).toBe(blocks.length * BLOCK)
    expect(blocks.slice(0, 9).every((entry) => entry.bytesDownloaded === BLOCK)).toBe(true)
    transfer.abort()
    await Promise.allSettled([...transfer.running()])
  })

  test('a slow download that keeps landing bytes is not restarted', async () => {
    const blocks = [block(0, 'pending'), block(1, 'pending'), block(2, 'pending')]
    let sources = 0
    const { state, transfer, failures } = harness(blocks, () => {
      sources += 1
      return {
        unknownSize: false,
        request: async (_offset: number, limit: number) => {
          await new Promise((resolve) => setTimeout(resolve, 15))
          return Buffer.alloc(limit, 3)
        },
        refresh: async () => {},
        dispose: async () => {}
      }
    })

    transfer.reconcile()
    transfer.tick(0)
    // Each chunk lands well past the stall threshold on the tick clock, but bytes keep
    // arriving between ticks, so the watchdog clock keeps restarting.
    await expect.poll(() => state.bytesDownloaded).toBeGreaterThan(0)
    transfer.tick(5_000)
    await expect.poll(() => blocks.every((entry) => entry.status === 'completed')).toBe(true)
    transfer.tick(10_000)
    expect(sources).toBe(1)
    expect(failures).toEqual([])
    transfer.abort()
    await Promise.allSettled([...transfer.running()])
  })

  test('paused and all-networks-off downloads are left alone, with a fresh grace after', async () => {
    const blocks = [block(0, 'pending')]
    let sources = 0
    const { state, transfer, failures } = harness(blocks, () => {
      sources += 1
      return {
        unknownSize: false,
        request: (_offset: number, _limit: number, signal: AbortSignal) =>
          new Promise<Buffer>((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
          }),
        refresh: async () => {},
        dispose: async () => {}
      }
    })

    transfer.reconcile()
    await expect.poll(() => blocks[0].status).toBe('downloading')
    transfer.tick(0)
    state.status = 'paused'
    transfer.tick(60_000)
    expect(sources).toBe(1)
    state.status = 'downloading'
    state.networks[0].enabled = false
    transfer.tick(120_000)
    expect(sources).toBe(1)
    state.networks[0].enabled = true
    transfer.tick(120_999)
    expect(sources).toBe(1)
    transfer.tick(121_000)
    await expect.poll(() => sources).toBe(2)
    expect(failures).toEqual([])
    transfer.abort()
    await Promise.allSettled([...transfer.running()])
  })

  test('fruitless recoveries back off and then fail resumable instead of looping', async () => {
    const blocks = [block(0, 'pending')]
    let sources = 0
    const { transfer, failures } = harness(
      blocks,
      () => {
        sources += 1
        return {
          unknownSize: false,
          request: () => new Promise<Buffer>(() => {}),
          refresh: async () => {},
          dispose: async () => {}
        }
      },
      { stallTimeoutMs: 1_000, maxStallTimeoutMs: 4_000, maxStallRecoveries: 2 }
    )

    transfer.reconcile()
    await expect.poll(() => blocks[0].status).toBe('downloading')
    transfer.tick(0)
    transfer.tick(1_000)
    await expect.poll(() => sources).toBe(2)
    // The second threshold is doubled: 1 s more is not enough, 2 s is.
    transfer.tick(2_000)
    expect(sources).toBe(2)
    transfer.tick(3_000)
    await expect.poll(() => sources).toBe(3)
    transfer.tick(7_000)
    expect(failures).toHaveLength(1)
    expect(failures[0]).toContain('stalled')
    transfer.tick(60_000)
    expect(sources).toBe(3)
    expect(failures).toHaveLength(1)
    await Promise.allSettled([...transfer.running()])
  })
})
