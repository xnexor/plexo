import type { Locator } from '@playwright/test'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  readLinuxDesktopEntry,
  refreshLinuxDesktopEntry,
  writeLinuxDesktopEntry
} from '../src/main/autostartDesktop'
import { expect, test, type FinchFetchApp } from './fixtures'

// Issue #258: Start FinchFetch minimized in system tray and launch at startup.
// Settings under General: "Launch on startup" and "Start minimized".

const MAGNET = `magnet:?xt=urn:btih:${'ab'.repeat(20)}&dn=startup.test`

async function openSettingsDialog(finchfetch: FinchFetchApp): Promise<Locator> {
  await finchfetch.page.getByRole('button', { name: 'Settings', exact: true }).click()
  return finchfetch.page.getByRole('dialog', { name: 'Settings' })
}

test.describe('startup and minimized settings @smoke', () => {
  test('start minimized and launch on startup settings persist across app relaunches', async ({
    finchfetch,
    dirs
  }) => {
    const initial = await finchfetch.page.evaluate(() => window.finchFetch.initialState)
    expect(initial.openAtLogin ?? false).toBe(false)
    expect(initial.startMinimized ?? false).toBe(false)

    await finchfetch.api.updateSettings({ openAtLogin: true, startMinimized: true })

    const settingsFile = join(dirs.userData, 'app-settings.json')
    const saved = JSON.parse(await readFile(settingsFile, 'utf8'))
    expect(saved.openAtLogin).toBe(true)
    expect(saved.startMinimized).toBe(true)

    if (process.platform === 'linux') {
      const desktopPath = join(dirs.userData, 'autostart', 'finchfetch.desktop')
      expect(existsSync(desktopPath)).toBe(true)
      const desktop = await readFile(desktopPath, 'utf8')
      expect(desktop).toContain('Exec="')
      expect(desktop).toContain('" --minimized')
    }

    await finchfetch.relaunch()

    const relaunched = await finchfetch.page.evaluate(() => window.finchFetch.initialState)
    expect(relaunched.openAtLogin).toBe(true)
    expect(relaunched.startMinimized).toBe(true)

    await finchfetch.api.updateSettings({ openAtLogin: false, startMinimized: false })
    if (process.platform === 'linux') {
      expect(existsSync(join(dirs.userData, 'autostart', 'finchfetch.desktop'))).toBe(false)
    }
    await finchfetch.relaunch()

    const restored = await finchfetch.page.evaluate(() => window.finchFetch.initialState)
    expect(restored.openAtLogin).toBe(false)
    expect(restored.startMinimized).toBe(false)
  })

  test('toggling startup and start minimized in settings UI saves and is kept by download reset', async ({
    finchfetch,
    dirs
  }) => {
    const dialog = await openSettingsDialog(finchfetch)
    const launchSwitch = dialog.getByRole('switch', { name: 'Launch on startup', exact: true })
    const minimizedSwitch = dialog.getByRole('switch', { name: 'Start minimized', exact: true })

    await expect(launchSwitch).not.toBeChecked()
    await expect(minimizedSwitch).toBeDisabled()

    await launchSwitch.check()
    await expect(minimizedSwitch).toBeEnabled()
    await minimizedSwitch.check()

    await expect(launchSwitch).toBeChecked()
    await expect(minimizedSwitch).toBeChecked()

    await dialog.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(dialog).toBeHidden()

    const settingsFile = join(dirs.userData, 'app-settings.json')
    const saved = JSON.parse(await readFile(settingsFile, 'utf8'))
    expect(saved.openAtLogin).toBe(true)
    expect(saved.startMinimized).toBe(true)

    // Reopen dialog to verify UI reflects saved settings
    const reopened = await openSettingsDialog(finchfetch)
    await expect(
      reopened.getByRole('switch', { name: 'Launch on startup', exact: true })
    ).toBeChecked()
    await expect(
      reopened.getByRole('switch', { name: 'Start minimized', exact: true })
    ).toBeChecked()

    // One download at a time in this fork: the count is pinned at 1, both steppers disabled.
    await expect(reopened.getByLabel('Downloads at once')).toHaveText('1')
    await expect(
      reopened.getByRole('button', { name: 'Decrease simultaneous downloads', exact: true })
    ).toBeDisabled()
    await expect(
      reopened.getByRole('button', { name: 'Increase simultaneous downloads', exact: true })
    ).toBeDisabled()

    // Change a download setting so "Reset to defaults" is enabled, then verify startup toggles stay on.
    await reopened.getByRole('switch', { name: 'Download notifications', exact: true }).check()

    await reopened.getByRole('button', { name: 'Reset to defaults', exact: true }).click()
    const confirmDialog = finchfetch.page.getByRole('alertdialog', {
      name: 'Reset all downloads to defaults?'
    })
    await confirmDialog.getByRole('button', { name: 'Reset to defaults', exact: true }).click()

    await expect(reopened.getByLabel('Downloads at once')).toHaveText('1')
    await expect(
      reopened.getByRole('switch', { name: 'Download notifications', exact: true })
    ).not.toBeChecked()
    await expect(
      reopened.getByRole('switch', { name: 'Launch on startup', exact: true })
    ).toBeChecked()
    await expect(
      reopened.getByRole('switch', { name: 'Start minimized', exact: true })
    ).toBeChecked()

    await reopened.getByRole('switch', { name: 'Start minimized', exact: true }).uncheck()
    await reopened.getByRole('switch', { name: 'Launch on startup', exact: true }).uncheck()
    await expect(
      reopened.getByRole('switch', { name: 'Start minimized', exact: true })
    ).toBeDisabled()
    await reopened.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(reopened).toBeHidden()

    const resetSaved = JSON.parse(await readFile(settingsFile, 'utf8'))
    expect(resetSaved.openAtLogin).toBe(false)
    expect(resetSaved.startMinimized).toBe(false)
  })

  test('one download at a time: a higher saved count never takes effect again', async ({
    finchfetch,
    dirs
  }) => {
    // A fresh profile already defaults to one.
    const fresh = await finchfetch.page.evaluate(() => window.finchFetch.initialState)
    expect(fresh.downloadsAtOnce).toBe(1)

    // A count saved by an older version loads as 1, not as what is in the file.
    const settingsFile = join(dirs.userData, 'app-settings.json')
    await finchfetch.quit()
    await writeFile(
      settingsFile,
      JSON.stringify({ downloadsAtOnce: 4, v1ErrorReporting: false }),
      'utf8'
    )
    await finchfetch.launch()
    const clamped = await finchfetch.page.evaluate(() => window.finchFetch.initialState)
    expect(clamped.downloadsAtOnce).toBe(1)

    // Asking for more over the API is clamped before it reaches the file, so a relaunch
    // cannot bring concurrency back either.
    await finchfetch.api.updateSettings({ downloadsAtOnce: 4 })
    expect(JSON.parse(await readFile(settingsFile, 'utf8')).downloadsAtOnce).toBe(1)
    await finchfetch.relaunch()
    const relaunched = await finchfetch.page.evaluate(() => window.finchFetch.initialState)
    expect(relaunched.downloadsAtOnce).toBe(1)
  })

  test('download notifications default off, toggle in settings UI, and persist across relaunches', async ({
    finchfetch,
    dirs
  }) => {
    const initial = await finchfetch.page.evaluate(() => window.finchFetch.initialState)
    expect(initial.downloadNotifications).toBe(false)

    // An unrelated saved setting must survive the toggle (settings migration).
    await finchfetch.api.updateSettings({ speedUnit: 'bits' })

    const dialog = await openSettingsDialog(finchfetch)
    const notificationsSwitch = dialog.getByRole('switch', {
      name: 'Download notifications',
      exact: true
    })
    await expect(notificationsSwitch).not.toBeChecked()
    await notificationsSwitch.check()
    await dialog.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(dialog).toBeHidden()

    const settingsFile = join(dirs.userData, 'app-settings.json')
    const saved = JSON.parse(await readFile(settingsFile, 'utf8'))
    expect(saved.downloadNotifications).toBe(true)
    expect(saved.speedUnit).toBe('bits')

    await finchfetch.relaunch()
    const relaunched = await finchfetch.page.evaluate(() => window.finchFetch.initialState)
    expect(relaunched.downloadNotifications).toBe(true)
    expect(relaunched.speedUnit).toBe('bits')

    const reopened = await openSettingsDialog(finchfetch)
    await expect(
      reopened.getByRole('switch', { name: 'Download notifications', exact: true })
    ).toBeChecked()
    await reopened.getByRole('switch', { name: 'Download notifications', exact: true }).uncheck()
    await reopened.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(reopened).toBeHidden()
    expect(JSON.parse(await readFile(settingsFile, 'utf8')).downloadNotifications).toBe(false)

    await finchfetch.relaunch()
    const restored = await finchfetch.page.evaluate(() => window.finchFetch.initialState)
    expect(restored.downloadNotifications).toBe(false)
  })

  test('launching with --minimized keeps the window hidden unless a link is passed', async ({
    finchfetch
  }) => {
    await finchfetch.quit()
    await finchfetch.launch({ FINCHFETCH_E2E_HIDE_WINDOW: '0' }, ['--minimized'])
    expect(finchfetch.alive).toBe(true)

    const hiddenVisible = await finchfetch.evaluateMain(
      ({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.isVisible(),
      null
    )
    expect(hiddenVisible).toBe(false)

    await finchfetch.quit()
    await finchfetch.launch({ FINCHFETCH_E2E_HIDE_WINDOW: '0' }, ['--minimized', MAGNET])
    await expect
      .poll(() =>
        finchfetch.evaluateMain(
          ({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.isVisible(),
          null
        )
      )
      .toBe(true)
    await expect(finchfetch.page.getByRole('textbox', { name: 'Link' })).toHaveValue(MAGNET)
  })

  test('saved startMinimized setting does not hide a manual launch', async ({ finchfetch }) => {
    await finchfetch.api.updateSettings({ startMinimized: true })
    await finchfetch.quit()
    await finchfetch.launch({ FINCHFETCH_E2E_HIDE_WINDOW: '0' })

    await expect
      .poll(() =>
        finchfetch.evaluateMain(
          ({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.isVisible(),
          null
        )
      )
      .toBe(true)
  })

  test('Linux preserves existing autostart entry when toggling only Start minimized', async ({
    finchfetch,
    dirs
  }) => {
    test.skip(process.platform !== 'linux', 'Linux XDG autostart only')
    await finchfetch.quit()

    const autostartDir = join(dirs.userData, 'autostart')
    const desktopPath = join(autostartDir, 'finchfetch.desktop')
    await mkdir(autostartDir, { recursive: true })
    await writeFile(
      desktopPath,
      '[Desktop Entry]\nType=Application\nName=FinchFetch\nExec="/usr/bin/finchfetch"\n',
      'utf8'
    )

    await finchfetch.launch()
    const initial = await finchfetch.page.evaluate(() => window.finchFetch.initialState)
    expect(initial.openAtLogin).toBe(true)
    expect(initial.startMinimized).toBe(false)

    const dialog = await openSettingsDialog(finchfetch)
    const launchSwitch = dialog.getByRole('switch', { name: 'Launch on startup', exact: true })
    const minimizedSwitch = dialog.getByRole('switch', { name: 'Start minimized', exact: true })
    await expect(launchSwitch).toBeChecked()
    await expect(minimizedSwitch).not.toBeChecked()

    await minimizedSwitch.check()
    await dialog.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(dialog).toBeHidden()

    expect(existsSync(desktopPath)).toBe(true)
    const updatedDesktop = await readFile(desktopPath, 'utf8')
    expect(updatedDesktop).toContain('" --minimized')
  })

  test('Linux autostart failure does not commit the dialog or leak its other settings', async ({
    finchfetch,
    dirs
  }) => {
    test.skip(process.platform !== 'linux', 'Linux XDG autostart only')
    const settingsFile = join(dirs.userData, 'app-settings.json')
    const before = JSON.parse(await readFile(settingsFile, 'utf8'))
    // A file where the directory belongs reliably fails even when tests run as root.
    await writeFile(join(dirs.userData, 'autostart'), 'not a directory')
    const dialog = await openSettingsDialog(finchfetch)
    await dialog.getByRole('switch', { name: 'Launch on startup', exact: true }).check()
    await dialog.getByRole('switch', { name: 'Download notifications', exact: true }).check()
    await dialog.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(dialog.getByRole('alert')).toBeVisible()
    await expect(dialog.getByRole('button', { name: 'Save', exact: true })).toBeEnabled()
    await expect(dialog).toBeVisible()
    expect(JSON.parse(await readFile(settingsFile, 'utf8'))).toEqual(before)
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
    await finchfetch.api.updateSettings({ speedUnit: 'bits' })
    expect(JSON.parse(await readFile(settingsFile, 'utf8'))).toEqual({
      ...before,
      speedUnit: 'bits'
    })
    await finchfetch.relaunch()
    const initial = await finchfetch.page.evaluate(() => window.finchFetch.initialState)
    expect(initial.openAtLogin).toBe(false)
    expect(initial.downloadsAtOnce).toBe(1)
    expect(initial.downloadNotifications).toBe(false)
    expect(initial.speedUnit).toBe('bits')
    expect(initial.downloadsDir).not.toBe('')
    await rm(join(dirs.userData, 'autostart'))
  })

  test('Linux startup refreshes stale AppImage path in autostart entry', async ({
    finchfetch,
    dirs
  }) => {
    test.skip(process.platform !== 'linux', 'Linux XDG autostart only')
    await finchfetch.quit()

    const autostartDir = join(dirs.userData, 'autostart')
    const desktopPath = join(autostartDir, 'finchfetch.desktop')
    await mkdir(autostartDir, { recursive: true })
    await writeFile(
      desktopPath,
      '[Desktop Entry]\nType=Application\nName=FinchFetch\nExec="/old/FinchFetch-1.0.0.AppImage" --minimized\n',
      'utf8'
    )

    await finchfetch.launch({ APPIMAGE: '/new/FinchFetch-1.0.1.AppImage' })
    const desktop = await readFile(desktopPath, 'utf8')
    expect(desktop).toContain('Exec="/new/FinchFetch-1.0.1.AppImage" --minimized')
  })

  test('Linux desktop entry helpers refresh AppImage paths, preserve flags, and respect disabled entries', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'finchfetch-autostart-'))
    const desktopPath = join(dir, 'autostart', 'finchfetch.desktop')
    try {
      await writeLinuxDesktopEntry(desktopPath, '/old/FinchFetch 100%.AppImage', true)
      const initial = await readFile(desktopPath, 'utf8')
      expect(initial).toContain('Exec="/old/FinchFetch 100%%.AppImage" --minimized')

      // Refreshes stale AppImage path while preserving --minimized when saved setting is unset.
      const updated = await refreshLinuxDesktopEntry(desktopPath, '/new/FinchFetch-1.0.1.AppImage')
      expect(updated).toBe(true)
      const refreshed = await readFile(desktopPath, 'utf8')
      expect(refreshed).toContain('Exec="/new/FinchFetch-1.0.1.AppImage" --minimized')

      // No-op when path and minimized flag already match.
      expect(await refreshLinuxDesktopEntry(desktopPath, '/new/FinchFetch-1.0.1.AppImage')).toBe(
        false
      )

      // Respects desktop-environment disabled entries (Hidden=true / X-GNOME-Autostart-enabled=false).
      await writeFile(
        desktopPath,
        '[Desktop Entry]\nType=Application\nExec="/old/FinchFetch.AppImage"\nHidden=true\n',
        'utf8'
      )
      expect(readLinuxDesktopEntry(desktopPath)?.enabled).toBe(false)
      expect(await refreshLinuxDesktopEntry(desktopPath, '/new/FinchFetch.AppImage')).toBe(false)

      await writeFile(
        desktopPath,
        '[Desktop Entry]\nType=Application\nExec="/old/FinchFetch.AppImage"\nX-GNOME-Autostart-enabled=false\n',
        'utf8'
      )
      expect(readLinuxDesktopEntry(desktopPath)?.enabled).toBe(false)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
