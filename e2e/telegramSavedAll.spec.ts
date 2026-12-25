import { readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test, type FinchFetchApp } from './fixtures'

/**
 * Opening Saved Messages scans all of it and lists every file the permanent
 * ledger does not know — not a 50-item batch. Download all queues that whole
 * list; the manager runs one at a time. Scanning alone starts nothing.
 */
test.use({
  appEnv: {
    FINCHFETCH_E2E_TELEGRAM_FAKE: '1',
    FINCHFETCH_E2E_TELEGRAM_ITEMS: '160'
  }
})

async function seedFinished(finchfetch: FinchFetchApp, from: number, to: number): Promise<void> {
  const entries = Array.from({ length: to - from }, (_, offset) => {
    const index = from + offset
    return {
      id: `seeded-${index}`,
      kind: 'telegram',
      url: `telegram://saved-messages/${5000 - index}`,
      fileName: `saved-${index}.mp4`,
      destinationPath: join(finchfetch.dirs.dest, `saved-${index}.mp4`),
      totalBytes: 4096 + index,
      bytesDownloaded: 4096 + index,
      startedAt: 1_700_000_000_000 + index,
      completedAt: 1_700_000_100_000 + index,
      unitsWritten: 1,
      networks: []
    }
  })
  await writeFile(join(finchfetch.dirs.userData, 'history.json'), JSON.stringify(entries))
}

async function openBrowser(finchfetch: FinchFetchApp): Promise<void> {
  await finchfetch.page.getByRole('button', { name: 'Telegram' }).first().click()
  const apiId = finchfetch.page.locator('#tg-api-id')
  if (await apiId.isVisible().catch(() => false)) {
    await apiId.fill('12345')
    await finchfetch.page.locator('#tg-api-hash').fill('fake-hash')
    await finchfetch.page.locator('#tg-phone').fill('+1 555 010 1234')
    await finchfetch.page.getByRole('button', { name: 'Send code' }).click()
  }
  await expect(
    finchfetch.page.getByRole('heading', { name: 'Telegram — Saved Messages' })
  ).toBeVisible()
}

async function prepare(finchfetch: FinchFetchApp, from: number, to: number): Promise<void> {
  await finchfetch.api.updateSettings({ destinationDir: finchfetch.dirs.dest })
  await finchfetch.quit()
  await seedFinished(finchfetch, from, to)
  await finchfetch.relaunch()
}

test('opening Saved lists every undownloaded file, not the first 50', async ({ finchfetch }) => {
  // The newest hundred are already downloaded; sixty older ones are new. The old
  // batching stopped at 50 new and hid the last ten behind another load.
  await prepare(finchfetch, 0, 100)
  await openBrowser(finchfetch)

  await expect(finchfetch.page.getByText('60 new items', { exact: true })).toBeVisible()
  await expect(
    finchfetch.page.getByRole('dialog').getByText('saved-100.mp4', { exact: true })
  ).toBeVisible()
  await expect(
    finchfetch.page.getByRole('dialog').getByText('saved-159.mp4', { exact: true })
  ).toBeVisible()
  await expect(
    finchfetch.page.getByRole('dialog').getByText('saved-99.mp4', { exact: true })
  ).toHaveCount(0)
  await expect(finchfetch.page.getByRole('button', { name: /^Download all 60/ })).toBeEnabled()
  // Scanning starts no download.
  expect(await finchfetch.all()).toHaveLength(100)

  // Refresh scans everything again and finds the same complete set.
  await finchfetch.page.getByRole('button', { name: 'Refresh' }).click()
  await expect(finchfetch.page.getByText('60 new items', { exact: true })).toBeVisible()
  await expect(
    finchfetch.page.getByRole('dialog').getByText('saved-159.mp4', { exact: true })
  ).toBeVisible()
  expect(await finchfetch.all()).toHaveLength(100)
})

test('Download all queues every new file once, with no duplicates', async ({ finchfetch }) => {
  await prepare(finchfetch, 0, 100)
  await openBrowser(finchfetch)
  await expect(finchfetch.page.getByText('60 new items', { exact: true })).toBeVisible()

  await finchfetch.page.getByRole('button', { name: /^Download all 60/ }).click()

  // The dialog closes onto the downloads list once everything is queued, and all
  // sixty files land exactly once — no " (1)" copies.
  await expect
    .poll(async () => (await readdir(finchfetch.dirs.dest)).length, { timeout: 60_000 })
    .toBe(60)
  const names = await readdir(finchfetch.dirs.dest)
  expect(names.some((name) => name.includes(' (1)'))).toBe(false)
  expect(new Set(names).size).toBe(60)

  // Reopening finds nothing new: the ledger recorded the whole batch.
  await openBrowser(finchfetch)
  await expect(finchfetch.page.getByText(/No new media in Saved Messages/)).toBeVisible()
})

test('a shorter remainder is listed whole; all downloaded lists nothing', async ({
  finchfetch
}) => {
  await prepare(finchfetch, 0, 150)
  await openBrowser(finchfetch)
  await expect(finchfetch.page.getByText('10 new items', { exact: true })).toBeVisible()
  await expect(
    finchfetch.page.getByRole('dialog').getByText('saved-159.mp4', { exact: true })
  ).toBeVisible()

  await finchfetch.quit()
  await seedFinished(finchfetch, 0, 160)
  await finchfetch.relaunch()
  await openBrowser(finchfetch)
  await expect(finchfetch.page.getByText(/No new media in Saved Messages/)).toBeVisible()
  await expect(finchfetch.page.getByRole('button', { name: /^Download all/ })).toBeDisabled()
})

test.describe('stopping a scan', () => {
  test.use({
    appEnv: {
      FINCHFETCH_E2E_TELEGRAM_FAKE: '1',
      FINCHFETCH_E2E_TELEGRAM_ITEMS: '500',
      FINCHFETCH_E2E_TELEGRAM_LIST_DELAY_MS: '400'
    }
  })

  test('Stop scanning keeps a labelled partial list and Download all stays off', async ({
    finchfetch
  }) => {
    await openBrowser(finchfetch)
    await expect(finchfetch.page.getByText(/Scanning Saved Messages/)).toBeVisible()
    await finchfetch.page.getByRole('button', { name: 'Stop scanning' }).click()
    await expect(finchfetch.page.getByText(/Scan stopped/)).toBeVisible()
    // "All" must never mean "the part the scan reached".
    await expect(finchfetch.page.getByRole('button', { name: /^Download all/ })).toBeDisabled()
    expect(await finchfetch.all()).toEqual([])
  })
})
