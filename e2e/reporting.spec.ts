import { expect, test } from '@playwright/test'
import { makeDirs, FinchFetchApp } from './fixtures'

// FinchFetch: crash reporting is removed. No welcome consent dialog, no Sentry
// bridge in the window, and the privacy switch is present but permanently off.
test('FinchFetch sends no crash reports @smoke', async () => {
  const { dirs, dispose } = await makeDirs()
  const app = new FinchFetchApp(dirs, {})
  try {
    await app.launch()
    await expect(app.page.getByRole('dialog')).toHaveCount(0)
    expect(await app.page.evaluate(() => window.finchFetch.initialState)).toMatchObject({
      v1ErrorReporting: false,
      reportingAvailability: 'unconfigured'
    })
    expect(await app.page.evaluate(() => '__SENTRY_IPC__' in window)).toBe(false)
    expect(await app.page.evaluate(() => '__SENTRY__RENDERER_INIT__' in window)).toBe(false)
    await app.page.keyboard.press(process.platform === 'darwin' ? 'Meta+,' : 'Control+,')
    const settings = app.page.getByRole('dialog', { name: 'Settings' })
    await settings.getByRole('button', { name: 'Privacy' }).click()
    const toggle = settings.getByRole('switch', { name: 'Send crash reports' })
    await expect(toggle).toBeDisabled()
    await expect(toggle).not.toBeChecked()
    await expect(settings.getByText(/includes no crash reporting/)).toBeVisible()
    await settings.getByRole('button', { name: 'Updates' }).click()
    await expect(settings.getByText(/has no automatic updater/)).toBeVisible()
  } finally {
    if (app.alive) await app.quit()
    await dispose()
  }
})
