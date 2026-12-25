import { existsSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test, type FinchFetchApp } from './fixtures'

// An earlier build's manager guard refused duplicates at start, but the Saved list
// still offered the old batches as "50 new": it only looked at capped history and the
// running downloads, and the dedup ledger was only written when a download finished —
// an upgraded install with a full destination folder had no telegram-downloaded.json
// at all. Opening Saved Messages now seeds the ledger from history and the destination
// folder and hides what it finds. The fake lists 160 items (saved-0.mp4 newest …
// saved-159.mp4 oldest, sizes 4096+index, message ids 5000 down).

test.use({
  appEnv: {
    FINCHFETCH_E2E_TELEGRAM_FAKE: '1',
    FINCHFETCH_E2E_TELEGRAM_ITEMS: '160'
  }
})

async function openBrowser(finchfetch: FinchFetchApp): Promise<void> {
  await finchfetch.page.getByRole('button', { name: 'Telegram' }).first().click()
  await finchfetch.page.locator('#tg-api-id').fill('12345')
  await finchfetch.page.locator('#tg-api-hash').fill('fake-hash')
  await finchfetch.page.locator('#tg-phone').fill('+1 555 010 1234')
  await finchfetch.page.getByRole('button', { name: 'Send code' }).click()
}

test.describe('Saved list dedup seeding from history and destination', () => {
  test('old destination files outside history are not offered as new, across refresh and relaunch', async ({
    finchfetch
  }) => {
    // The whole first batch is already in the destination folder, downloaded before
    // the ledger existed: history knows none of it and there is no ledger yet.
    for (let index = 0; index < 50; index++) {
      await writeFile(
        join(finchfetch.dirs.dest, `saved-${index}.mp4`),
        Buffer.alloc(4096 + index, 7)
      )
    }
    // Same name, different known size: a different file, still offered.
    await writeFile(join(finchfetch.dirs.dest, 'saved-50.mp4'), Buffer.alloc(10, 7))
    // A duplicate copy under its (1) name hides the original.
    await writeFile(join(finchfetch.dirs.dest, 'saved-51 (1).mp4'), Buffer.alloc(4096 + 51, 7))
    // An unfinished staging file hides its name at any size.
    await writeFile(join(finchfetch.dirs.dest, 'saved-52.mp4.finchfetch'), Buffer.alloc(100, 7))
    // One finished download history still remembers, its file present: seeded with
    // its real Telegram identity.
    await writeFile(join(finchfetch.dirs.dest, 'saved-53.mp4'), Buffer.alloc(4096 + 53, 7))
    await writeFile(
      join(finchfetch.dirs.userData, 'history.json'),
      JSON.stringify([
        {
          id: 'seeded-53',
          kind: 'telegram',
          url: 'telegram://saved-messages/4947',
          fileName: 'saved-53.mp4',
          destinationPath: join(finchfetch.dirs.dest, 'saved-53.mp4'),
          totalBytes: 4096 + 53,
          bytesDownloaded: 4096 + 53,
          startedAt: 1_700_000_000_000,
          completedAt: 1_700_000_100_000,
          unitsWritten: 1,
          networks: []
        }
      ])
    )
    const ledgerPath = join(finchfetch.dirs.userData, 'telegram-downloaded.json')
    expect(existsSync(ledgerPath)).toBe(false)

    await finchfetch.api.updateSettings({ destinationDir: finchfetch.dirs.dest })
    await finchfetch.relaunch()
    await openBrowser(finchfetch)

    // The whole chat is scanned: saved-50 (different size) and saved-54 onward
    // are the new media (160 - 53 hidden = 107); none of saved-0…49, 51, 52 or 53 is offered.
    const list = finchfetch.page.getByRole('group', { name: 'Saved Messages media' })
    await expect(finchfetch.page.getByText('107 new items')).toBeVisible()
    await expect(list).toContainText('saved-50.mp4')
    await expect(list).toContainText('saved-54.mp4')
    await expect(list).toContainText('saved-159.mp4')
    await expect(list).not.toContainText('saved-0.mp4')
    await expect(list).not.toContainText('saved-49.mp4')
    await expect(list).not.toContainText('saved-51.mp4')
    await expect(list).not.toContainText('saved-52.mp4')
    await expect(list).not.toContainText('saved-53.mp4')

    // Opening the list seeded the permanent ledger: destination batch, the (1)
    // copy and the history entry, each once. The .finchfetch staging file hides its
    // name in the list but is not a download, so it is not written into the ledger.
    const ledgerText = await readFile(ledgerPath, 'utf-8')
    const ledger = JSON.parse(ledgerText) as Array<Record<string, unknown>>
    expect(ledger).toHaveLength(53)
    expect(ledger.some((entry) => entry.fileName === 'saved-0.mp4')).toBe(true)
    expect(ledger.some((entry) => entry.fileName === 'saved-51 (1).mp4')).toBe(true)
    expect(ledger.some((entry) => entry.fileName === 'saved-52.mp4')).toBe(false)
    expect(
      ledger.some(
        (entry) =>
          entry.fileName === 'saved-53.mp4' && entry.url === 'telegram://saved-messages/4947'
      )
    ).toBe(true)

    // Seeding again on Refresh is idempotent: same list, same ledger bytes.
    await finchfetch.page.getByRole('button', { name: 'Refresh' }).click()
    await expect(finchfetch.page.getByText('107 new items')).toBeVisible()
    expect(await readFile(ledgerPath, 'utf-8')).toBe(ledgerText)

    // And it survives a relaunch: the ledger is read back, not rebuilt differently.
    await finchfetch.relaunch()
    await openBrowser(finchfetch)
    await expect(finchfetch.page.getByText('107 new items')).toBeVisible()
    const relisted = finchfetch.page.getByRole('group', { name: 'Saved Messages media' })
    await expect(relisted).toContainText('saved-54.mp4')
    await expect(relisted).not.toContainText('saved-0.mp4')
    expect(await readFile(ledgerPath, 'utf-8')).toBe(ledgerText)
  })
})
