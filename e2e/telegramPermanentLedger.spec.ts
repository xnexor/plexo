import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test, type FinchFetchApp } from './fixtures'

// Permanent download ledger: telegram-downloaded.json in userData is the app's own
// notebook of everything ever downloaded from Saved Messages. Moving the whole
// download folder to another disk, deleting a file, emptying the destination or
// pointing FinchFetch at a new empty folder must never make a downloaded file look new
// again — seeding only adds records, and no record is ever forgotten. The only way
// back is the user's explicit choice: "Show downloaded" in Saved Messages, ticking
// that row, and downloading it again (allowRedownload). A `.finchfetch` staging file is
// not a download: it hides its name only while it sits in the destination, and is
// not written into the permanent ledger. Fake items: saved-<index>.mp4, message
// 5000-index, size 4096+index, fileId document:fake-<index+1>.

test.use({
  appEnv: {
    FINCHFETCH_E2E_TELEGRAM_FAKE: '1',
    FINCHFETCH_E2E_TELEGRAM_ITEMS: '10'
  }
})

interface LedgerRecord {
  url: string
  fileId?: string
  fileName: string
  totalBytes: number
  bytesDownloaded: number
  destinationPath: string
  completedAt: number
  unfinished?: boolean
  seeded?: boolean
}

async function readLedger(finchfetch: FinchFetchApp): Promise<LedgerRecord[]> {
  return JSON.parse(
    await readFile(join(finchfetch.dirs.userData, 'telegram-downloaded.json'), 'utf-8')
  ) as LedgerRecord[]
}

async function startSaved(
  finchfetch: FinchFetchApp,
  index: number,
  destinationDir: string,
  allowRedownload?: boolean
): Promise<string> {
  return finchfetch.api.startDownload({
    kind: 'telegram',
    messageId: 5000 - index,
    fileId: `document:fake-${index + 1}`,
    mediaType: 'video',
    url: `telegram://saved-messages/${5000 - index}`,
    destinationDir,
    suggestedFileName: `saved-${index}.mp4`,
    totalBytes: 4096 + index,
    supportsRanges: true,
    interfaceIds: (await finchfetch.api.listInterfaces()).map((iface) => iface.id),
    etag: null,
    lastModified: null,
    ...(allowRedownload && { allowRedownload: true })
  })
}

test.describe('permanent Telegram download ledger', () => {
  test('records survive deletion, a moved folder, a new empty destination, restart and re-seeding', async ({
    finchfetch
  }) => {
    const oldFolder = join(finchfetch.dirs.dest, '..', 'old-disk')
    // An earlier build ledger: one finished download (its file long gone) and one seeded
    // record whose file is also gone. Neither may be forgotten or pruned.
    await writeFile(
      join(finchfetch.dirs.userData, 'telegram-downloaded.json'),
      JSON.stringify([
        {
          url: 'telegram://saved-messages/5000',
          fileId: 'document:fake-1',
          fileName: 'saved-0.mp4',
          totalBytes: 4096,
          bytesDownloaded: 4096,
          destinationPath: join(oldFolder, 'saved-0.mp4'),
          completedAt: 1_700_000_000_000
        },
        {
          url: `telegram://destination/${encodeURIComponent(join(oldFolder, 'saved-1.mp4'))}`,
          fileName: 'saved-1.mp4',
          totalBytes: 4097,
          bytesDownloaded: 4097,
          destinationPath: join(oldFolder, 'saved-1.mp4'),
          completedAt: 1_700_000_100_000,
          seeded: true
        }
      ])
    )
    // History remembers saved-2, but its file was moved away with the folder.
    await writeFile(
      join(finchfetch.dirs.userData, 'history.json'),
      JSON.stringify([
        {
          id: 'history-2',
          kind: 'telegram',
          url: 'telegram://saved-messages/4998',
          fileId: 'document:fake-3',
          fileName: 'saved-2.mp4',
          destinationPath: join(oldFolder, 'saved-2.mp4'),
          totalBytes: 4098,
          bytesDownloaded: 4098,
          startedAt: 1_700_000_200_000,
          completedAt: 1_700_000_300_000,
          unitsWritten: 1,
          networks: []
        }
      ])
    )
    // The destination still holds saved-3 and an unfinished saved-4 staging file.
    await writeFile(join(finchfetch.dirs.dest, 'saved-3.mp4'), Buffer.alloc(4099, 7))
    await writeFile(join(finchfetch.dirs.dest, 'saved-4.mp4.finchfetch'), Buffer.alloc(100, 7))

    // Seeding migrates history (file present or not) and the destination into the
    // ledger, keeps the old records, and reports every permanent record plus the
    // transient unfinished one to the Saved list.
    const seeded = await finchfetch.api.telegramDownloadedEntries(finchfetch.dirs.dest)
    expect(seeded.map((entry) => entry.fileName).sort()).toEqual([
      'saved-0.mp4',
      'saved-1.mp4',
      'saved-2.mp4',
      'saved-3.mp4',
      'saved-4.mp4'
    ])
    const ledger = await readLedger(finchfetch)
    expect(ledger.map((entry) => entry.fileName).sort()).toEqual([
      'saved-0.mp4',
      'saved-1.mp4',
      'saved-2.mp4',
      'saved-3.mp4'
    ])
    // Each permanent record keeps name, stable Telegram id where known, size and date.
    const byName = new Map(ledger.map((entry) => [entry.fileName, entry]))
    expect(byName.get('saved-0.mp4')).toMatchObject({
      fileId: 'document:fake-1',
      totalBytes: 4096,
      completedAt: 1_700_000_000_000
    })
    expect(byName.get('saved-2.mp4')).toMatchObject({
      fileId: 'document:fake-3',
      totalBytes: 4098,
      completedAt: 1_700_000_300_000
    })
    expect(byName.get('saved-3.mp4')?.totalBytes).toBe(4099)
    expect(ledger.some((entry) => entry.unfinished)).toBe(false)
    const recordCount = ledger.length

    // The whole folder moves to another disk: destination empties, the staging
    // file goes with it, and FinchFetch is pointed at a new empty folder.
    const movedTo = join(finchfetch.dirs.dest, '..', 'moved-folder')
    await rename(finchfetch.dirs.dest, movedTo)
    await mkdir(finchfetch.dirs.dest)
    const newDestination = join(finchfetch.dirs.dest, '..', 'new-empty-destination')
    await mkdir(newDestination)

    for (const destination of [finchfetch.dirs.dest, newDestination]) {
      const entries = await finchfetch.api.telegramDownloadedEntries(destination)
      // saved-4 was only unfinished: with its .finchfetch gone it is new again. The
      // downloaded four stay hidden wherever the destination points.
      expect(entries.map((entry) => entry.fileName).sort()).toEqual([
        'saved-0.mp4',
        'saved-1.mp4',
        'saved-2.mp4',
        'saved-3.mp4'
      ])
      expect(await readLedger(finchfetch)).toHaveLength(recordCount)
    }

    // Restart and seed again: still the same records, none lost, none duplicated.
    await finchfetch.relaunch()
    await finchfetch.api.telegramDownloadedEntries(newDestination)
    await finchfetch.api.telegramDownloadedEntries(newDestination)
    const afterRestart = await readLedger(finchfetch)
    expect(afterRestart).toHaveLength(recordCount)
    expect(afterRestart.map((entry) => entry.fileName).sort()).toEqual(
      ledger.map((entry) => entry.fileName).sort()
    )

    // The manager refuses saved-0 even though no copy exists in the new folder…
    await expect(startSaved(finchfetch, 0, newDestination)).rejects.toThrow(/Already downloaded/)
    expect(await readdir(newDestination)).toEqual([])

    // …and only the explicit re-download choice starts it again.
    const id = await startSaved(finchfetch, 0, newDestination, true)
    await expect
      .poll(async () => (await finchfetch.byId(id))?.status, { timeout: 30_000 })
      .toBe('completed')
    expect(await readdir(newDestination)).toEqual(['saved-0.mp4'])
    expect((await readLedger(finchfetch)).length).toBeGreaterThanOrEqual(recordCount)
  })

  test('deleting a downloaded file does not offer it as new; Show downloaded re-downloads it explicitly', async ({
    finchfetch
  }) => {
    // saved-0 already downloaded and seeded, then its file deleted.
    await writeFile(join(finchfetch.dirs.dest, 'saved-0.mp4'), Buffer.alloc(4096, 7))
    await finchfetch.api.updateSettings({ destinationDir: finchfetch.dirs.dest })
    await finchfetch.relaunch()
    await finchfetch.api.telegramDownloadedEntries(finchfetch.dirs.dest)
    await rm(join(finchfetch.dirs.dest, 'saved-0.mp4'))

    await finchfetch.page.getByRole('button', { name: 'Telegram' }).first().click()
    await finchfetch.page.locator('#tg-api-id').fill('12345')
    await finchfetch.page.locator('#tg-api-hash').fill('fake-hash')
    await finchfetch.page.locator('#tg-phone').fill('+1 555 010 1234')
    await finchfetch.page.getByRole('button', { name: 'Send code' }).click()

    const list = finchfetch.page.getByRole('group', { name: 'Saved Messages media' })
    await expect(finchfetch.page.getByText('9 new items')).toBeVisible()
    await expect(list).not.toContainText('saved-0.mp4')
    await expect(list).toContainText('saved-1.mp4')

    // The explicit path: show downloaded, tick that row, download it again.
    await finchfetch.page.getByRole('checkbox', { name: 'Show downloaded' }).click()
    await expect(list).toContainText('saved-0.mp4')
    await expect(list).toContainText('already downloaded')
    await list.locator('label', { hasText: 'saved-0.mp4' }).getByRole('checkbox').click()
    await finchfetch.page.getByRole('button', { name: /Download 1/ }).click()
    await expect
      .poll(async () => (await readdir(finchfetch.dirs.dest)).sort(), { timeout: 30_000 })
      .toEqual(['saved-0.mp4'])
  })
})

test.describe('permanent ledger migration safety', () => {
  test('a corrupt ledger is copied aside and malformed records are kept, never dropped', async ({
    finchfetch
  }) => {
    const ledgerPath = join(finchfetch.dirs.userData, 'telegram-downloaded.json')
    await writeFile(join(finchfetch.dirs.dest, 'saved-0.mp4'), Buffer.alloc(4096, 7))

    // Corrupt JSON: seeding preserves the bytes in a .corrupt- copy and rebuilds.
    await writeFile(ledgerPath, '{"broken": ')
    await finchfetch.api.telegramDownloadedEntries(finchfetch.dirs.dest)
    const names = await readdir(finchfetch.dirs.userData)
    const backup = names.find((name) => name.startsWith('telegram-downloaded.json.corrupt-'))
    expect(backup).toBeTruthy()
    expect(await readFile(join(finchfetch.dirs.userData, backup as string), 'utf-8')).toBe(
      '{"broken": '
    )
    expect((await readLedger(finchfetch)).map((entry) => entry.fileName)).toEqual(['saved-0.mp4'])

    // A malformed record beside a valid one survives seeding untouched.
    const malformed = { note: 'from another version', fileName: 'mystery.mp4' }
    await writeFile(ledgerPath, JSON.stringify([malformed, ...(await readLedger(finchfetch))]))
    await finchfetch.api.telegramDownloadedEntries(finchfetch.dirs.dest)
    const raw = JSON.parse(await readFile(ledgerPath, 'utf-8')) as unknown[]
    expect(raw).toContainEqual(malformed)
    expect(raw).toHaveLength(2)
  })

  test('a pre-rename .plexo staging file hides its name but never enters the ledger', async ({
    finchfetch
  }) => {
    await writeFile(join(finchfetch.dirs.dest, 'saved-5.mp4.plexo'), Buffer.alloc(100, 7))
    const seeded = await finchfetch.api.telegramDownloadedEntries(finchfetch.dirs.dest)
    expect(seeded.map((entry) => entry.fileName)).toContain('saved-5.mp4')
    expect(seeded.find((entry) => entry.fileName === 'saved-5.mp4')?.unfinished).toBe(true)
    const ledger = await readLedger(finchfetch).catch(() => [])
    expect(ledger.map((entry) => entry.fileName)).not.toContain('saved-5.mp4')
    // The manager refuses to start a second copy beside the legacy partial.
    await expect(startSaved(finchfetch, 5, finchfetch.dirs.dest)).rejects.toThrow(
      /Already downloading|Already downloaded/
    )
    expect(await readdir(finchfetch.dirs.dest)).toEqual(['saved-5.mp4.plexo'])
  })
})
