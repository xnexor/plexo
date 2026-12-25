import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { DownloadNetwork, TelegramMediaType } from '../src/shared/types'
import { expect, test, type FinchFetchApp } from './fixtures'
import { seededBytes } from './origin'

// Downloading from Telegram: the service is the e2e double (FINCHFETCH_E2E_TELEGRAM_FAKE=1), so
// the real transfer, manager, queue and persistence run against a source that serves seeded
// bytes and inflicts the DC's faults — a flood-wait, a stale file reference, per-region caps
// on the request size, and a photo whose size only the download itself learns.

const KB = 1024

/** Reads the finished download from the destination and compares it byte for byte with the
 * fake's seeded output — a halving or retry bug that wrote the right size in wrong places
 * would fail here. The bytes match because the double's generator and `seededBytes` are the
 * same xorshift from the same seed. */
async function expectDownloadedBytes(
  finchfetch: FinchFetchApp,
  namePrefix: string,
  size: number,
  seed: number
): Promise<void> {
  const names = await readdir(finchfetch.dirs.dest)
  const name = names.find((entry) => entry.startsWith(namePrefix))
  expect(name, `${namePrefix} should be in the destination`).toBeDefined()
  const actual = await readFile(join(finchfetch.dirs.dest, name!))
  expect(
    actual.equals(seededBytes(size, seed)),
    `${namePrefix}'s bytes should match the fake's seeded output`
  ).toBe(true)
}

test.use({
  appEnv: {
    FINCHFETCH_E2E_TELEGRAM_FAKE: '1',
    // 500ms a chunk: a 3 MiB file takes ~3s, leaving a solid window to pause it mid-flight.
    FINCHFETCH_E2E_TELEGRAM_DELAY_MS: '500'
  }
})

async function startItem(
  finchfetch: FinchFetchApp,
  messageId: number,
  mediaType: TelegramMediaType,
  fileName: string,
  totalBytes: number
): Promise<string> {
  return finchfetch.api.startDownload({
    kind: 'telegram',
    messageId,
    mediaType,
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

test.describe('Telegram Saved Messages downloads', () => {
  test('signs in through the dialog, lists media, and downloads a video and a photo @smoke', async ({
    finchfetch
  }) => {
    // The dialog saves where the app's destination setting says: point it at the test's folder
    // and relaunch, so the files land where the byte check reads them.
    await finchfetch.api.updateSettings({ destinationDir: finchfetch.dirs.dest })
    await finchfetch.relaunch()

    await finchfetch.page.getByRole('button', { name: 'Telegram' }).first().click()
    await finchfetch.page.locator('#tg-api-id').fill('12345')
    await finchfetch.page.locator('#tg-api-hash').fill('fake-hash')
    await finchfetch.page.locator('#tg-phone').fill('+1 555 010 1234')
    await finchfetch.page.getByRole('button', { name: 'Send code' }).click()

    // Signed in: the media browser is there, the login form isn't.
    const list = finchfetch.page.getByRole('group', { name: 'Saved Messages media' })
    await list.waitFor()
    await expect(finchfetch.page.locator('#tg-api-id')).toHaveCount(0)
    await expect(list).toContainText('clip.mp4')
    await expect(list).toContainText('shot.jpg')

    // Select all ticks every new item; unticking one leaves the other two.
    await finchfetch.page.getByText('Select all').click()
    await expect(finchfetch.page.getByRole('button', { name: /Download 3/ })).toBeVisible()
    await finchfetch.page.getByText('flaky.zip').click()
    await finchfetch.page.getByRole('button', { name: /Download 2/ }).click()

    await expect
      .poll(
        async () => (await finchfetch.all()).filter((state) => state.status === 'completed').length,
        {
          timeout: 30_000
        }
      )
      .toBe(2)
    const finished = (await finchfetch.all()).filter((state) => state.status === 'completed')
    // The video's size was known ahead; the photo's size only the download itself learned.
    // (Completion order and name suffixes aren't: whichever finished first sorts first.)
    const video = finished.find((state) => state.fileName.startsWith('clip'))
    const photo = finished.find((state) => state.fileName.startsWith('shot'))
    expect(video?.totalBytes).toBe(3 * KB * KB)
    expect(photo?.totalBytes).toBe(2 * KB * KB + 12345)
    // And the bytes are the fake's, in the right places.
    await expectDownloadedBytes(finchfetch, 'clip', 3 * KB * KB, 11)
    await expectDownloadedBytes(finchfetch, 'shot', 2 * KB * KB + 12345, 22)

    // Only new media shows: the two just downloaded are gone from the list,
    // the one not downloaded yet is still there.
    await finchfetch.page.getByRole('button', { name: 'Telegram' }).first().click()
    const relisted = finchfetch.page.getByRole('group', { name: 'Saved Messages media' })
    await expect(relisted).toContainText('flaky.zip')
    await expect(relisted).not.toContainText('clip.mp4')
    await expect(relisted).not.toContainText('shot.jpg')
  })

  test('a flaky file survives a flood-wait, a stale file reference and region caps', async ({
    finchfetch
  }) => {
    const id = await startItem(finchfetch, 3, 'document', 'flaky.zip', 3 * KB * KB)
    const done = await finchfetch.waitForStatus('completed', 30_000)
    expect(done.id).toBe(id)
    expect(done.totalBytes).toBe(3 * KB * KB)
    await expectDownloadedBytes(finchfetch, 'flaky', 3 * KB * KB, 33)
  })

  test('a paused download resumes after a relaunch', async ({ finchfetch }) => {
    const id = await startItem(finchfetch, 1, 'video', 'clip.mp4', 3 * KB * KB)
    // Pause straight away: the chunks take 500ms each, so this lands mid-download.
    await finchfetch.api.pauseDownload(id)
    const paused = await finchfetch.waitForStatus('paused', 15_000)
    expect(paused.id).toBe(id)

    await finchfetch.relaunch()
    const restored = (await finchfetch.all()).find((state) => state.id === id)
    expect(restored?.status).toBe('paused')

    await finchfetch.api.resumeDownload(id)
    const done = await finchfetch.waitForStatus('completed', 30_000)
    expect(done.id).toBe(id)
  })

  test('keeps to the speed limit', async ({ finchfetch }) => {
    await finchfetch.api.updateSettings({ speedLimit: 512 * KB })
    const started = Date.now()
    await startItem(finchfetch, 1, 'video', 'clip.mp4', 3 * KB * KB)
    await finchfetch.waitForStatus('completed', 30_000)
    // 3 MiB at 512 KB/s is 6 s; unthrottled, the fake serves it in under 1 s.
    expect(Date.now() - started).toBeGreaterThan(5_000)
  })

  test('the Settings network selection applies to an existing paused download', async ({
    finchfetch
  }) => {
    const interfaces = await finchfetch.api.listInterfaces()
    expect(interfaces.length).toBeGreaterThan(0)
    const target = interfaces[0].id
    const id = await startItem(finchfetch, 1, 'video', 'clip.mp4', 3 * KB * KB)
    await finchfetch.api.pauseDownload(id)
    await finchfetch.waitForStatus('paused', 15_000)
    const networkOf = async (): Promise<DownloadNetwork | undefined> =>
      (await finchfetch.all())
        .find((state) => state.id === id)
        ?.networks.find((network) => network.id === target)
    expect((await networkOf())?.enabled).toBe(true)

    // Off in Settings (saved explicitly for every network present): the existing
    // download shows it off too, not only downloads started afterwards.
    await finchfetch.api.updateSettings({
      networkPreferences: Object.fromEntries(
        interfaces.map((iface) => [iface.id, { off: iface.id === target }])
      )
    })
    await expect.poll(async () => (await networkOf())?.enabled).toBe(false)
    expect((await networkOf())?.status).toBe('off')

    // Back on in Settings: available to the same download again.
    await finchfetch.api.updateSettings({
      networkPreferences: Object.fromEntries(interfaces.map((iface) => [iface.id, { off: false }]))
    })
    await expect.poll(async () => (await networkOf())?.enabled).toBe(true)
  })
})
