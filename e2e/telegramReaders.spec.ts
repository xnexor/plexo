import { expect, test } from '@playwright/test'
import { TelegramTransfer } from '../src/main/download/telegramTransfer'
import { Meters, type TransferHost } from '../src/main/download/transfer'
import {
  DEFAULT_TELEGRAM_READER_COUNT,
  sanitizeTelegramReaderCount,
  telegramReaderPoolSize,
  type TelegramReaderCount
} from '../src/shared/telegramReaders'
import type {
  HttpBlockState,
  StartTelegramDownloadRequest,
  TelegramDownloadState
} from '../src/shared/types'

test.describe('telegram reader count @smoke', () => {
  test('only 8, 12 and 16 are accepted; anything else falls back to the default', () => {
    expect(sanitizeTelegramReaderCount(8)).toBe(8)
    expect(sanitizeTelegramReaderCount(12)).toBe(12)
    expect(sanitizeTelegramReaderCount(16)).toBe(16)
    for (const bad of [0, 7, 9, 32, '12', null, undefined, Number.NaN]) {
      expect(sanitizeTelegramReaderCount(bad)).toBeUndefined()
    }
    expect(DEFAULT_TELEGRAM_READER_COUNT).toBe(8)
    expect(telegramReaderPoolSize(undefined, 100, false)).toBe(8)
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
})
