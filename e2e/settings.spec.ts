import { mkdir, readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { toDisplayPath } from '../src/renderer/src/utils/format'
import { expect, test } from './fixtures'

/** The destination picker goes through native OS UI — stub it. */
async function stubNativeUi(
  finchfetch: import('./fixtures').FinchFetchApp,
  destination: string
): Promise<void> {
  await finchfetch.evaluateMain(({ dialog }, dest) => {
    dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [dest] })) as never
  }, destination)
}

/** A folder as the app shows it. Folders under the home folder are shortened to "~/..." (see
 * toDisplayPath), and on Windows the temp folder these tests run in is under home, so the full
 * path never appears there. What is saved is still the full path, which the tests below read
 * from app-settings.json where it matters. */
async function shown(
  finchfetch: import('./fixtures').FinchFetchApp,
  folder: string
): Promise<string> {
  const home = await finchfetch.evaluateMain(({ app }) => app.getPath('home'), null)
  return toDisplayPath(folder, home)
}

test.describe('pinned default download location & settings preferences', () => {
  test('Settings dialog opens via status bar button and shortcut', async ({ finchfetch }) => {
    const page = finchfetch.page
    // Open via status bar button
    const settingsBtn = page.getByRole('button', { name: 'Settings', exact: true })
    await expect(settingsBtn).toBeVisible()
    await settingsBtn.click()
    const dialog = page.getByRole('dialog', { name: 'Settings' })
    await expect(dialog).toBeVisible()
    await dialog.getByRole('button', { name: 'Cancel' }).click()
    await expect(dialog).toBeHidden()

    // Open via keyboard shortcut
    const isMac = await finchfetch.evaluateMain(() => process.platform === 'darwin', null)
    await page.keyboard.press(isMac ? 'Meta+,' : 'Control+,')
    await expect(dialog).toBeVisible()
    await dialog.getByRole('button', { name: 'Cancel' }).click()
    await expect(dialog).toBeHidden()
  })

  test('pinned default download directory persists across relaunches', async ({
    finchfetch,
    dirs
  }) => {
    const customDir = join(dirs.dest, 'PinnedDownloads')
    await mkdir(customDir, { recursive: true })
    await stubNativeUi(finchfetch, customDir)

    const page = finchfetch.page
    await page.getByRole('button', { name: 'Settings', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'Settings' })
    await expect(dialog).toBeVisible()

    // Under Default download folder section, click Change
    const defaultFolderSection = dialog.locator('section', { hasText: 'Default download folder' })
    await defaultFolderSection.getByRole('button', { name: 'Change' }).click()
    // Save
    await dialog.getByRole('button', { name: 'Save' }).click()
    await expect(dialog).toBeHidden()

    // Verify New download defaults to pinned folder
    await finchfetch.newDownload()
    const newDownloadDialog = page.getByRole('dialog', { name: 'New download' })
    await expect(newDownloadDialog.getByText(await shown(finchfetch, customDir))).toBeVisible()
    await page.keyboard.press('Escape')

    // Relaunch app and verify setting persisted
    await finchfetch.relaunch()
    const pageAfter = finchfetch.page
    await pageAfter.getByRole('button', { name: 'Settings', exact: true }).click()
    const dialogAfter = pageAfter.getByRole('dialog', { name: 'Settings' })
    const sectionAfter = dialogAfter.locator('section', { hasText: 'Default download folder' })
    await expect(sectionAfter.getByText(await shown(finchfetch, customDir))).toBeVisible()
    await dialogAfter.getByRole('button', { name: 'Cancel' }).click()
  })

  test('one-off folder changes in New Download do not overwrite pinned default', async ({
    finchfetch,
    dirs,
    serve
  }) => {
    const pinnedDir = join(dirs.dest, 'PinnedDir')
    const oneOffDir = join(dirs.dest, 'OneOffDir')
    await mkdir(pinnedDir, { recursive: true })
    await mkdir(oneOffDir, { recursive: true })

    await finchfetch.api.updateSettings({ defaultDestinationDir: pinnedDir })
    await finchfetch.relaunch()
    await stubNativeUi(finchfetch, oneOffDir)

    const origin = await serve({ size: 1024 })
    const link = await finchfetch.newDownload()
    await link.fill(origin.url())

    const newDownloadDialog = finchfetch.page.getByRole('dialog', { name: 'New download' })
    await expect(newDownloadDialog.getByText(await shown(finchfetch, pinnedDir))).toBeVisible()

    // Change folder for this one download
    await newDownloadDialog.getByRole('button', { name: 'Change' }).click()
    await expect(newDownloadDialog.getByText(await shown(finchfetch, oneOffDir))).toBeVisible()

    // Start download
    await newDownloadDialog.getByRole('button', { name: 'Download' }).click()
    await finchfetch.waitForHttpStatus('completed')

    // Navigate back to downloads list
    await finchfetch.page.getByRole('button', { name: 'Downloads' }).click()

    // Open New download again — it must still default to pinnedDir!
    await finchfetch.newDownload()
    await expect(newDownloadDialog.getByText(await shown(finchfetch, pinnedDir))).toBeVisible()
    await finchfetch.page.keyboard.press('Escape')
  })

  test('changing default download directory updates the destination', async ({
    finchfetch,
    dirs
  }) => {
    const customDir = join(dirs.dest, 'CustomDir')
    const secondDir = join(dirs.dest, 'SecondDir')
    await mkdir(customDir, { recursive: true })
    await mkdir(secondDir, { recursive: true })
    await finchfetch.api.updateSettings({ defaultDestinationDir: customDir })
    await finchfetch.relaunch()
    await stubNativeUi(finchfetch, secondDir)

    const page = finchfetch.page
    await page.getByRole('button', { name: 'Settings', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'Settings' })
    const section = dialog.locator('section', { hasText: 'Default download folder' })
    await expect(section.getByText(await shown(finchfetch, customDir))).toBeVisible()

    // Click Change
    await section.getByRole('button', { name: 'Change' }).click()
    await dialog.getByRole('button', { name: 'Save' }).click()
    await expect(dialog).toBeHidden()

    // Verify settings updated on disk
    const saved = JSON.parse(await readFile(join(dirs.userData, 'app-settings.json'), 'utf8'))
    expect(saved.defaultDestinationDir).toBe(secondDir)
  })

  test('a missing pinned folder falls back safely and can be changed', async ({
    finchfetch,
    dirs
  }) => {
    const missingDir = join(dirs.dest, 'unplugged')

    await finchfetch.api.updateSettings({
      defaultDestinationDir: missingDir
    })
    await finchfetch.relaunch()

    await finchfetch.newDownload()
    const dialog = finchfetch.page.getByRole('dialog', { name: 'New download' })
    const destinationRow = dialog.getByText('Save to', { exact: true }).locator('..')
    // Main rejects the missing pinned folder before the renderer sees it, so the dialog shows its
    // usable fallback and exposes Change.
    await expect(destinationRow).toBeVisible()
    await expect(destinationRow).not.toContainText(await shown(finchfetch, missingDir))
    await expect(destinationRow.getByRole('button', { name: 'Change' })).toBeVisible()
    await finchfetch.page.keyboard.press('Escape')

    // Verify Settings also indicates that the pinned folder is missing
    await finchfetch.page.getByRole('button', { name: 'Settings', exact: true }).click()
    const settingsDialog = finchfetch.page.getByRole('dialog', { name: 'Settings' })
    const section = settingsDialog.locator('section', { hasText: 'Default download folder' })
    await expect(section.getByText(/folder missing/i)).toBeVisible()
    await settingsDialog.getByRole('button', { name: 'Cancel' }).click()
  })

  test('pinned default folder can be unpinned with Reset to default', async ({
    finchfetch,
    dirs
  }) => {
    const customDir = join(dirs.dest, 'PinnedToUnpin')
    await mkdir(customDir, { recursive: true })
    await finchfetch.api.updateSettings({ defaultDestinationDir: customDir })
    await finchfetch.relaunch()

    const page = finchfetch.page
    await page.getByRole('button', { name: 'Settings', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'Settings' })
    const section = dialog.locator('section', { hasText: 'Default download folder' })
    await expect(section.getByText(await shown(finchfetch, customDir))).toBeVisible()

    // Click Reset to default
    const resetBtn = section.getByRole('button', { name: 'Reset to default' })
    await expect(resetBtn).toBeVisible()
    await resetBtn.click()

    // Button disappears and Save persists unpinned state
    await expect(resetBtn).toBeHidden()
    await dialog.getByRole('button', { name: 'Save' }).click()
    await expect(dialog).toBeHidden()

    // Verify disk settings have cleared defaultDestinationDir
    const saved = JSON.parse(await readFile(join(dirs.userData, 'app-settings.json'), 'utf8'))
    expect(saved.defaultDestinationDir).toBeUndefined()
  })

  test('Settings shows the effective legacy download folder', async ({ finchfetch, dirs }) => {
    const legacyDir = join(dirs.dest, 'LegacyDownloads')
    await mkdir(legacyDir, { recursive: true })
    await finchfetch.api.updateSettings({ destinationDir: legacyDir })
    await finchfetch.relaunch()

    await finchfetch.page.getByRole('button', { name: 'Settings', exact: true }).click()
    const section = finchfetch.page
      .getByRole('dialog', { name: 'Settings' })
      .locator('section', { hasText: 'Default download folder' })
    await expect(section.getByText(await shown(finchfetch, legacyDir))).toBeVisible()
    await expect(section.getByText('(system default)')).toBeHidden()
    await finchfetch.page.getByRole('button', { name: 'Cancel' }).click()
  })

  test('without pinned default, folder changes in New Download update remembered destination', async ({
    finchfetch,
    dirs,
    serve
  }) => {
    const rememberedDir = join(dirs.dest, 'RememberedDir')
    await mkdir(rememberedDir, { recursive: true })
    await stubNativeUi(finchfetch, rememberedDir)

    const origin = await serve({ size: 1024 })
    const link = await finchfetch.newDownload()
    await link.fill(origin.url())

    const dialog = finchfetch.page.getByRole('dialog', { name: 'New download' })
    await dialog.getByRole('button', { name: 'Change' }).click()
    await expect(dialog.getByText(await shown(finchfetch, rememberedDir))).toBeVisible()
    await dialog.getByRole('button', { name: 'Download' }).click()
    await finchfetch.waitForHttpStatus('completed')

    // Next new download without a pinned default should remember this directory
    await finchfetch.page.getByRole('button', { name: 'Downloads' }).click()
    await finchfetch.newDownload()
    const dialogNext = finchfetch.page.getByRole('dialog', { name: 'New download' })
    await expect(dialogNext.getByText(await shown(finchfetch, rememberedDir))).toBeVisible()
    await finchfetch.page.keyboard.press('Escape')

    // Verify settings updated on disk
    const saved = JSON.parse(await readFile(join(dirs.userData, 'app-settings.json'), 'utf8'))
    expect(saved.destinationDir).toBe(rememberedDir)
    expect(saved.defaultDestinationDir).toBeUndefined()
  })

  test('resumed download continues saving to its original destination directory', async ({
    finchfetch,
    dirs,
    serve
  }) => {
    const originalDir = join(dirs.dest, 'OriginalDest')
    const newDefaultDir = join(dirs.dest, 'NewDefaultDest')
    await mkdir(originalDir, { recursive: true })
    await mkdir(newDefaultDir, { recursive: true })

    await stubNativeUi(finchfetch, originalDir)
    const origin = await serve({ size: 100 * 1024, bytesPerSecond: 20 * 1024 })
    const link = await finchfetch.newDownload()
    await link.fill(origin.url())

    const dialog = finchfetch.page.getByRole('dialog', { name: 'New download' })
    await dialog.getByRole('button', { name: 'Change' }).click()
    await expect(dialog.getByText(await shown(finchfetch, originalDir))).toBeVisible()
    await dialog.getByRole('button', { name: 'Download' }).click()

    // Wait for the download to start and pause it
    const pauseBtn = finchfetch.page.getByRole('button', { name: 'Pause', exact: true })
    await expect(pauseBtn).toBeVisible()
    await pauseBtn.click()
    await finchfetch.waitForHttpStatus('paused')

    // Change default destination directory in Settings
    await finchfetch.api.updateSettings({ defaultDestinationDir: newDefaultDir })
    await finchfetch.relaunch()

    // Resume the download
    const resumeBtn = finchfetch.page.getByRole('button', { name: 'Resume test.bin' })
    await expect(resumeBtn).toBeVisible()
    await resumeBtn.click()
    await finchfetch.waitForHttpStatus('completed')

    // Verify completed file exists in originalDir, not newDefaultDir
    const originalFiles = await readdir(originalDir)
    expect(originalFiles.length).toBeGreaterThan(0)
    const newDefaultFiles = await readdir(newDefaultDir)
    expect(newDefaultFiles.length).toBe(0)

    // And verify subsequent new download defaults to newDefaultDir
    await finchfetch.newDownload()
    const newDialog = finchfetch.page.getByRole('dialog', { name: 'New download' })
    await expect(newDialog.getByText(await shown(finchfetch, newDefaultDir))).toBeVisible()
    await finchfetch.page.keyboard.press('Escape')
  })

  test('Telegram connections per download defaults to 8, saves 12 and survives a relaunch', async ({
    finchfetch,
    dirs
  }) => {
    const page = finchfetch.page
    await page.getByRole('button', { name: 'Settings', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'Settings' })
    const group = dialog.getByRole('group', { name: 'Telegram connections per download' })
    await expect(group.getByRole('button', { name: '8 connections' })).toHaveAttribute(
      'aria-pressed',
      'true'
    )
    await group.getByRole('button', { name: '12 connections' }).click()
    await dialog.getByRole('button', { name: 'Save' }).click()
    await expect(dialog).toBeHidden()
    const saved = JSON.parse(await readFile(join(dirs.userData, 'app-settings.json'), 'utf8'))
    expect(saved.telegramReaderCount).toBe(12)

    await finchfetch.relaunch()
    await finchfetch.page.getByRole('button', { name: 'Settings', exact: true }).click()
    const dialogAfter = finchfetch.page.getByRole('dialog', { name: 'Settings' })
    await expect(
      dialogAfter
        .getByRole('group', { name: 'Telegram connections per download' })
        .getByRole('button', { name: '12 connections' })
    ).toHaveAttribute('aria-pressed', 'true')
    await dialogAfter.getByRole('button', { name: 'Cancel' }).click()

    // A count that isn't 4, 8, 12 or 16 is dropped on save, back to the default.
    await finchfetch.api.updateSettings({ telegramReaderCount: 99 as never })
    const afterBad = JSON.parse(await readFile(join(dirs.userData, 'app-settings.json'), 'utf8'))
    expect(afterBad.telegramReaderCount).toBeUndefined()
  })
})
