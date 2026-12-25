import { existsSync } from 'node:fs'
import { BLOCK, expect, test } from './fixtures'

// One download at a time in this fork (DOWNLOADS_AT_ONCE max is 1): Resume all must queue
// the rest instead of starting everything at once, which is why nobody would press it.
test('Resume all starts one and queues the rest; cancel and Finished are untouched @smoke', async ({
  finchfetch,
  serve
}) => {
  // A finished download first: nothing below may disturb it or its file.
  const doneOrigin = await serve({ size: BLOCK, seed: 41 })
  const doneId = await finchfetch.start(doneOrigin.url(), doneOrigin.sha256, {
    fileName: 'finished.bin'
  })
  await expect.poll(async () => (await finchfetch.byId(doneId))?.status).toBe('completed')
  const finished = await finchfetch.byId(doneId)
  expect(finished?.destinationPath).toBeTruthy()
  expect(existsSync(finished!.destinationPath)).toBe(true)

  const origins = await Promise.all([42, 43, 44].map((seed) => serve({ size: 8 * BLOCK, seed })))
  const held = origins.map((origin) => origin.hold(2 * BLOCK))
  const ids: string[] = []
  for (const [index, origin] of origins.entries()) {
    ids.push(
      await finchfetch.start(origin.url(), origin.sha256, { fileName: `queued-${index}.bin` })
    )
  }
  await held[0]
  const statuses = async (): Promise<(string | undefined)[]> =>
    Promise.all(ids.map(async (id) => (await finchfetch.byId(id))?.status))
  expect(await statuses()).toEqual(['downloading', 'queued', 'queued'])

  // Pause all keeps every one's place and progress; Resume all then starts exactly one.
  const page = finchfetch.page
  await page.getByRole('button', { name: 'Pause all', exact: true }).click()
  await expect.poll(statuses).toEqual(['paused', 'paused', 'paused'])
  const keptProgress = (await finchfetch.byId(ids[0]))?.bytesDownloaded ?? 0
  expect(keptProgress).toBeGreaterThan(0)

  await page.getByRole('button', { name: 'Resume all', exact: true }).click()
  await expect
    .poll(async () => {
      const now = await statuses()
      return {
        downloading: now.filter((status) => status === 'downloading').length,
        queued: now.filter((status) => status === 'queued').length
      }
    })
    .toEqual({ downloading: 1, queued: 2 })
  // The one that had progress kept it, wherever it landed in the queue.
  expect((await finchfetch.byId(ids[0]))?.bytesDownloaded).toBeGreaterThanOrEqual(keptProgress)

  // Cancelling a queued one removes just it; the running one and the other queued carry on.
  const before = await statuses()
  const queuedIndex = before.indexOf('queued')
  await finchfetch.api.cancelDownload(ids[queuedIndex])
  await expect.poll(async () => (await finchfetch.byId(ids[queuedIndex]))?.status).toBe('cancelled')
  const after = await statuses()
  expect(after.filter((status) => status === 'downloading')).toHaveLength(1)
  expect(after.filter((status) => status === 'queued')).toHaveLength(1)

  // The rest finish one after the other, and the finished download is still finished.
  for (const origin of origins) origin.release()
  for (const [index, id] of ids.entries()) {
    if (index === queuedIndex) continue
    await expect
      .poll(async () => (await finchfetch.byId(id))?.status, { timeout: 20_000 })
      .toBe('completed')
  }
  expect((await finchfetch.byId(doneId))?.status).toBe('completed')
  expect(existsSync(finished!.destinationPath)).toBe(true)
})
