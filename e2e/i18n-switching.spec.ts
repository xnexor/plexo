import { mkdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import type { Locator } from '@playwright/test'
import { expect, type FinchFetchApp } from './fixtures'
import { test } from './i18n-fixtures'

async function chooseChinese(finchfetch: FinchFetchApp): Promise<Locator> {
  await finchfetch.page.getByRole('button', { name: 'Settings', exact: true }).click()
  const dialog = finchfetch.page.getByRole('dialog', { name: 'Settings', exact: true })
  await dialog.getByRole('button', { name: 'Language', exact: true }).click()
  await finchfetch.page.getByRole('menuitemradio', { name: '简体中文 (test)', exact: true }).click()
  return dialog
}

async function savedLanguage(finchfetch: FinchFetchApp): Promise<string> {
  const settings = JSON.parse(
    await readFile(join(finchfetch.dirs.userData, 'app-settings.json'), 'utf8')
  ) as { language: string }
  return settings.language
}

/** FinchFetch has no updater, so the main process's language is checked through
 * the saved setting and the renderer's own translated settings dialog instead. */
async function expectMainLanguage(
  finchfetch: FinchFetchApp,
  language: 'en' | 'zh-CN'
): Promise<void> {
  expect(await savedLanguage(finchfetch)).toBe(language)
}

test.describe('language switching @smoke', () => {
  // Share one isolated build rather than rebuilding it in each parallel worker.
  test.describe.configure({ mode: 'default' })

  test('Cancel discards a drafted language without changing either process or disk', async ({
    finchfetch
  }) => {
    const dialog = await chooseChinese(finchfetch)
    expect(await finchfetch.page.evaluate(() => document.documentElement.lang)).toBe('en')
    expect(await savedLanguage(finchfetch)).toBe('en')
    await expectMainLanguage(finchfetch, 'en')
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
    await expect(dialog).toBeHidden()
    expect(await finchfetch.page.evaluate(() => document.documentElement.lang)).toBe('en')
    expect(await savedLanguage(finchfetch)).toBe('en')
    await expectMainLanguage(finchfetch, 'en')
    await finchfetch.page.getByRole('button', { name: 'Settings', exact: true }).click()
    await expect(dialog.getByRole('button', { name: 'Language', exact: true })).toHaveText(
      'English'
    )
  })

  test('Save applies translations in both processes and restores them after restart', async ({
    finchfetch
  }) => {
    const dialog = await chooseChinese(finchfetch)
    await dialog.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(dialog).toBeHidden()
    expect(await finchfetch.page.evaluate(() => document.documentElement.lang)).toBe('zh-CN')
    expect(await savedLanguage(finchfetch)).toBe('zh-CN')
    await expectMainLanguage(finchfetch, 'zh-CN')
    await finchfetch.page.getByRole('button', { name: 'Settings', exact: true }).click()
    await expect(dialog.getByRole('heading', { name: '语言 (test)', exact: true })).toBeVisible()
    // This key is intentionally absent from the partial fixture locale.
    await expect(
      dialog.getByText('Applies on Save. Currently covers menus, update dialogs and notifications.')
    ).toBeVisible()
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()

    await finchfetch.relaunch()
    expect(await finchfetch.page.evaluate(() => window.finchFetch.initialState.language)).toBe(
      'zh-CN'
    )
    expect(await finchfetch.page.evaluate(() => document.documentElement.lang)).toBe('zh-CN')
    await expectMainLanguage(finchfetch, 'zh-CN')
    await finchfetch.page.getByRole('button', { name: 'Settings', exact: true }).click()
    await expect(
      finchfetch.page.getByRole('button', { name: '语言 (test)', exact: true })
    ).toHaveText('简体中文 (test)')
  })

  test('failed Save preserves both languages and the draft can be retried', async ({
    finchfetch
  }) => {
    const dialog = await chooseChinese(finchfetch)
    // Make the atomic settings write fail on every OS, without relying on permission bits.
    const temporaryPath = join(
      finchfetch.dirs.userData,
      `app-settings.json.${finchfetch.electronApp.process().pid}.tmp`
    )
    await mkdir(temporaryPath)
    try {
      await dialog.getByRole('button', { name: 'Save', exact: true }).click()
      await expect(dialog.getByRole('alert')).toBeVisible()
      await expect(dialog.getByRole('button', { name: 'Save', exact: true })).toBeEnabled()
      expect(await finchfetch.page.evaluate(() => document.documentElement.lang)).toBe('en')
      expect(await savedLanguage(finchfetch)).toBe('en')
      await expectMainLanguage(finchfetch, 'en')
      await expect(dialog.getByRole('button', { name: 'Language', exact: true })).toHaveText(
        '简体中文 (test)'
      )
    } finally {
      await rm(temporaryPath, { recursive: true, force: true })
    }

    await dialog.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(dialog).toBeHidden()
    expect(await savedLanguage(finchfetch)).toBe('zh-CN')
    expect(await finchfetch.page.evaluate(() => document.documentElement.lang)).toBe('zh-CN')
    await expectMainLanguage(finchfetch, 'zh-CN')
  })
})
