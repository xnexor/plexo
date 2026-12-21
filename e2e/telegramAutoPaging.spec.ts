import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test, type PlexoApp } from './fixtures'

// babak.12: no Load older button. Opening the Telegram dialog (or Refresh) pages past the
// already-downloaded batches by itself until the first 50 undownloaded items show; download
// that batch, reopen, and the next undownloaded batch is there. The fake lists 160 generated
// items (saved-0.mp4 newest … saved-159.mp4 oldest, message ids 5000 down), paged 50
// messages at a time like the real service; history.json is seeded with the batches a test
// wants counted as already downloaded.

test.use({
  appEnv: {
    PLEXO_E2E_TELEGRAM_FAKE: '1',
    PLEXO_E2E_TELEGRAM_ITEMS: '160'
  }
})

/** Marks generated items [from, to) as finished downloads, then relaunches so history loads. */
async function seedFinished(plexo: PlexoApp, from: number, to: number): Promise<void> {
  const entries = Array.from({ length: to - from }, (_, offset) => {
    const index = from + offset
    return {
      id: `seeded-${index}`,
      kind: 'telegram',
      url: `telegram://saved-messages/${5000 - index}`,
      fileName: `saved-${index}.mp4`,
      destinationPath: join(plexo.dirs.dest, `saved-${index}.mp4`),
      totalBytes: 4096 + index,
      bytesDownloaded: 4096 + index,
      startedAt: 1_700_000_000_000 + index,
      completedAt: 1_700_000_100_000 + index,
      unitsWritten: 1,
      networks: []
    }
  })
  await writeFile(join(plexo.dirs.userData, 'history.json'), JSON.stringify(entries))
  await plexo.relaunch()
}

/** Opens the Telegram dialog and signs in through the fake, landing in the media browser. */
async function openBrowser(plexo: PlexoApp): Promise<void> {
  await plexo.page.getByRole('button', { name: 'Telegram' }).first().click()
  await plexo.page.locator('#tg-api-id').fill('12345')
  await plexo.page.locator('#tg-api-hash').fill('fake-hash')
  await plexo.page.locator('#tg-phone').fill('+1 555 010 1234')
  await plexo.page.getByRole('button', { name: 'Send code' }).click()
}

test.describe('Telegram dialog auto-paging to undownloaded media', () => {
  test('opening pages past downloaded batches to the first 50 new, with no Load older button', async ({
    plexo
  }) => {
    // The newest two pages (100 items) are already downloaded: the dialog must page past
    // both on its own and land on saved-100 … saved-149.
    await seedFinished(plexo, 0, 100)
    await openBrowser(plexo)

    const list = plexo.page.getByRole('group', { name: 'Saved Messages media' })
    await expect(plexo.page.getByText('50 new items')).toBeVisible()
    await expect(list).toContainText('saved-100.mp4')
    await expect(list).not.toContainText('saved-99.mp4')
    await expect(plexo.page.getByRole('button', { name: 'Load older' })).toHaveCount(0)

    // Refresh auto-pages again from the newest and lands on the same batch.
    await plexo.page.getByRole('button', { name: 'Refresh' }).click()
    await expect(plexo.page.getByText('50 new items')).toBeVisible()
    await expect(list).toContainText('saved-100.mp4')
    await expect(plexo.page.getByRole('button', { name: 'Load older' })).toHaveCount(0)

    // That batch downloaded too: reopening lands on the last 10, still with no button.
    await seedFinished(plexo, 0, 150)
    await openBrowser(plexo)
    await expect(plexo.page.getByText('10 new items')).toBeVisible()
    // The relaunch replaced the page, so the list locator is taken again.
    const relisted = plexo.page.getByRole('group', { name: 'Saved Messages media' })
    await expect(relisted).toContainText('saved-150.mp4')
    await expect(relisted).toContainText('saved-159.mp4')
    await expect(plexo.page.getByRole('button', { name: 'Load older' })).toHaveCount(0)
  })

  test('everything downloaded ends at No new media, with no Load older button', async ({
    plexo
  }) => {
    await seedFinished(plexo, 0, 160)
    await openBrowser(plexo)

    await expect(
      plexo.page.getByText(
        'No new media in Saved Messages — everything here is already downloaded.'
      )
    ).toBeVisible()
    await expect(plexo.page.getByRole('button', { name: 'Load older' })).toHaveCount(0)
    await expect(plexo.page.getByRole('button', { name: 'Download', exact: true })).toBeDisabled()
  })
})
