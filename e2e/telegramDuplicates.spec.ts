import { existsSync } from 'node:fs'
import { readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import { newTelegramMediaItems } from '../src/shared/telegramDedup'
import type { FinishedDownload, TelegramMediaItem } from '../src/shared/types'
import { expect as appExpect, test as appTest, type FinchFetchApp } from './fixtures'

// Duplicates must never download again (an earlier build): the dialog's dedup used to be the only
// guard, over a history capped at 500 — with more finished files than that, the oldest
// fell out of history, the browser offered them as new in batches of 50, and starting a
// batch saved second copies as `name (1)`. These tests pin every identity a duplicate can
// arrive under, and the manager's own refusal at start.

function item(overrides: Partial<TelegramMediaItem>): TelegramMediaItem {
  return {
    messageId: 10091,
    type: 'photo',
    fileName: 'photo_10091.jpg',
    mimeType: 'image/jpeg',
    totalBytes: 0,
    date: 1_700_000_000,
    ...overrides
  }
}

function finished(overrides: Partial<FinishedDownload>): FinishedDownload {
  return {
    id: 'finished-1',
    kind: 'telegram',
    url: 'telegram://saved-messages/10091',
    fileName: 'photo_10091.jpg',
    destinationPath: '/downloads/photo_10091.jpg',
    totalBytes: 0,
    bytesDownloaded: 122_750,
    speedBytesPerSec: 0,
    status: 'completed',
    networks: [],
    totalBlocks: 1,
    blockSizeBytes: 1024 * 1024,
    startedAt: 1_700_000_000_000,
    completedAt: 1_700_000_100_000,
    unitsWritten: 1,
    ...overrides
  } as unknown as FinishedDownload
}

test.describe('Telegram duplicate detection @smoke', () => {
  test('the same message again is hidden, photo size unknown and all', () => {
    expect(newTelegramMediaItems([item({})], [finished({})])).toEqual([])
  })

  test('the same photo forwarded under a new message is hidden by its file id', () => {
    const forwarded = item({ messageId: 20000, fileName: 'photo_20000.jpg', fileId: 'photo:42' })
    const done = finished({ fileId: 'photo:42' })
    expect(newTelegramMediaItems([forwarded], [done])).toEqual([])
  })

  test('the same document forwarded again is hidden by name and size', () => {
    const forwarded = item({
      messageId: 20001,
      type: 'video',
      fileName: 'BmI_XR4NG08A3pe9.mp4',
      mimeType: 'video/mp4',
      totalBytes: 1_929_755
    })
    const done = finished({
      url: 'telegram://saved-messages/9000',
      fileName: 'BmI_XR4NG08A3pe9.mp4',
      destinationPath: '/downloads/BmI_XR4NG08A3pe9.mp4',
      totalBytes: 1_929_755,
      bytesDownloaded: 1_929_755
    })
    expect(newTelegramMediaItems([forwarded], [done])).toEqual([])
  })

  test('a finished entry kept under a duplicate (1) name still hides the original', () => {
    const done = finished({
      url: 'telegram://saved-messages/9000',
      fileName: 'clip (1).mp4',
      destinationPath: '/downloads/clip (1).mp4',
      totalBytes: 4096,
      bytesDownloaded: 4096
    })
    const again = item({
      messageId: 20002,
      type: 'video',
      fileName: 'clip.mp4',
      mimeType: 'video/mp4',
      totalBytes: 4096
    })
    expect(newTelegramMediaItems([again], [done])).toEqual([])
  })

  test('repeat copies inside one large batch keep only the first', () => {
    const batch = [
      item({ messageId: 1, fileName: 'photo_1.jpg', fileId: 'photo:7' }),
      item({ messageId: 2, fileName: 'photo_2.jpg', fileId: 'photo:7' }),
      item({
        messageId: 3,
        type: 'video',
        fileName: 'clip.mp4',
        mimeType: 'video/mp4',
        totalBytes: 4096
      }),
      item({
        messageId: 4,
        type: 'video',
        fileName: 'clip.mp4',
        mimeType: 'video/mp4',
        totalBytes: 4096
      })
    ]
    expect(newTelegramMediaItems(batch, []).map((entry) => entry.messageId)).toEqual([1, 3])
  })

  test('history capped at 500 forgets the oldest finished, which is how batches returned', () => {
    // The live folder held 1,073 files: with history capped at 500 entries, the oldest
    // finished downloads fell out of it and the browser offered them as new again, 50 at
    // a time. The full entry list hides the item; the capped one does not — which is why
    // the manager now also checks its uncapped ledger and the destination folder.
    const entries = Array.from({ length: 600 }, (_, index) =>
      finished({
        id: `finished-${index}`,
        url: `telegram://saved-messages/${20000 - index}`,
        fileName: `photo_${20000 - index}.jpg`,
        destinationPath: `/downloads/photo_${20000 - index}.jpg`
      })
    )
    const oldest = item({ messageId: 19401, fileName: 'photo_19401.jpg' })
    expect(newTelegramMediaItems([oldest], entries)).toEqual([])
    expect(newTelegramMediaItems([oldest], entries.slice(0, 500))).toEqual([oldest])
  })

  test('an unfinished .finchfetch entry hides its name at any size', () => {
    const staging = {
      kind: 'telegram' as const,
      url: 'telegram://destination/clip.mp4.finchfetch',
      fileName: 'clip.mp4',
      destinationPath: '/downloads/clip.mp4.finchfetch',
      totalBytes: 100,
      bytesDownloaded: 100,
      completedAt: 1_700_000_100_000,
      unfinished: true
    }
    const again = item({
      messageId: 20004,
      type: 'video',
      fileName: 'clip.mp4',
      mimeType: 'video/mp4',
      totalBytes: 4096
    })
    expect(newTelegramMediaItems([again], [staging])).toEqual([])
  })

  test('same name, different known size is a different file and stays', () => {
    const done = finished({
      url: 'telegram://saved-messages/9000',
      fileName: 'clip.mp4',
      destinationPath: '/downloads/clip.mp4',
      totalBytes: 4096,
      bytesDownloaded: 4096
    })
    const other = item({
      messageId: 20003,
      type: 'video',
      fileName: 'clip.mp4',
      mimeType: 'video/mp4',
      totalBytes: 8192
    })
    expect(newTelegramMediaItems([other], [done])).toEqual([other])
  })
})

appTest.use({ appEnv: { FINCHFETCH_E2E_TELEGRAM_FAKE: '1' } })

async function startFake(
  finchfetch: FinchFetchApp,
  messageId: number,
  fileName: string,
  totalBytes: number
): Promise<string> {
  return finchfetch.api.startDownload({
    kind: 'telegram',
    messageId,
    mediaType: 'video',
    url: `telegram://saved-messages/${messageId}`,
    destinationDir: finchfetch.dirs.dest,
    suggestedFileName: fileName,
    totalBytes,
    supportsRanges: true,
    interfaceIds: (await finchfetch.api.listInterfaces()).map((iface) => iface.id),
    etag: null,
    lastModified: null
  })
}

appTest.describe('Telegram duplicate refusal at start', () => {
  appTest(
    'a file already in the destination folder is refused, with no (1) copy @smoke',
    async ({ finchfetch }) => {
      // The original is already there, same name and size, but history knows nothing of it
      // (downloaded before the ledger, or fallen out of the capped history): the manager
      // must still refuse, and must not create clip (1).mp4 or its .finchfetch.
      await writeFile(join(finchfetch.dirs.dest, 'clip.mp4'), Buffer.alloc(3 * 1024 * 1024, 7))
      await appExpect(startFake(finchfetch, 1, 'clip.mp4', 3 * 1024 * 1024)).rejects.toThrow(
        /Already downloaded/
      )
      expect((await readdir(finchfetch.dirs.dest)).sort()).toEqual(['clip.mp4'])
    }
  )

  appTest(
    'downloading, relaunching and starting the same file again is refused @smoke',
    async ({ finchfetch }) => {
      const id = await startFake(finchfetch, 1, 'clip.mp4', 3 * 1024 * 1024)
      await appExpect
        .poll(async () => (await finchfetch.byId(id))?.status, { timeout: 30_000 })
        .toBe('completed')
      // A second start in the same session, and another after a relaunch (history and the
      // dedup ledger are what survive), are both refused; no second copy appears.
      await appExpect(startFake(finchfetch, 1, 'clip.mp4', 3 * 1024 * 1024)).rejects.toThrow(
        /Already downloaded/
      )
      await finchfetch.relaunch()
      await appExpect(startFake(finchfetch, 1, 'clip.mp4', 3 * 1024 * 1024)).rejects.toThrow(
        /Already downloaded/
      )
      const names = await readdir(finchfetch.dirs.dest)
      expect(names.sort()).toEqual(['clip.mp4'])
      expect(existsSync(join(finchfetch.dirs.dest, 'clip (1).mp4'))).toBe(false)
    }
  )

  appTest('a whole batch started at once queues each file only once', async ({ finchfetch }) => {
    const attempts = await Promise.allSettled([
      startFake(finchfetch, 1, 'clip.mp4', 3 * 1024 * 1024),
      startFake(finchfetch, 1, 'clip.mp4', 3 * 1024 * 1024),
      startFake(finchfetch, 1, 'clip.mp4', 3 * 1024 * 1024)
    ])
    expect(attempts.filter((attempt) => attempt.status === 'fulfilled')).toHaveLength(1)
    expect(attempts.filter((attempt) => attempt.status === 'rejected')).toHaveLength(2)
    const running = (await finchfetch.all()).filter((state) => state.fileName.startsWith('clip'))
    expect(running).toHaveLength(1)
  })
})
