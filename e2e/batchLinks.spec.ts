import { readdir } from 'node:fs/promises'
import { BLOCK, expect, test } from './fixtures'

// FinchFetch: many links pasted at once. Duplicates and lines without a link are
// counted and dropped, a dead link is reported and left in the box, and the rest
// are queued and downloaded.
test('pasting several links queues them all @smoke', async ({ finchfetch, serve, dirs }) => {
  const origin = await serve({ size: 8 * BLOCK })
  origin.setRule(({ path }) => (path.includes('dead') ? { status: 403 } : 'ok'))
  await finchfetch.evaluateMain(({ dialog }, dest) => {
    dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [dest] })) as never
  }, dirs.dest)

  const link = await finchfetch.newDownload()
  await finchfetch.page.getByRole('button', { name: 'Change' }).click()
  const one = origin.url('/files/one.bin')
  const two = origin.url('/files/two.bin')
  const dead = origin.url('/files/dead.bin')
  await link.fill([one, two, one, 'not a link', dead].join('\n'))

  const dialog = finchfetch.page.getByRole('dialog', { name: 'New download' })
  await expect(dialog.getByText(/3 links ready/)).toBeVisible()
  await expect(dialog.getByText(/1 duplicate removed/)).toBeVisible()
  await expect(dialog.getByText(/1 line without a link ignored/)).toBeVisible()

  await dialog.getByRole('button', { name: /Download 3 links|Add 3 links to queue/ }).click()
  await expect(dialog.getByText(/Added 2 of 3 links to the queue/)).toBeVisible()
  await expect(dialog.getByText(/1 failed and stayed in the box/)).toBeVisible()
  await expect(link).toHaveValue(dead)

  await expect
    .poll(async () => (await readdir(dirs.dest)).sort(), { timeout: 20_000 })
    .toEqual(['one.bin', 'two.bin'])
  const downloads = await finchfetch.all()
  expect(downloads).toHaveLength(2)
  expect(downloads.every((download) => download.status === 'completed')).toBe(true)
})
