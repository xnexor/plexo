import { mkdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import type { Locator } from '@playwright/test'
import { expect, type PlexoApp } from './fixtures'
import { test } from './i18n-fixtures'

async function chooseChinese(plexo: PlexoApp): Promise<Locator> {
  await plexo.page.getByRole('button', { name: 'Settings', exact: true }).click()
  const dialog = plexo.page.getByRole('dialog', { name: 'Settings', exact: true })
  await dialog.getByRole('button', { name: 'Language', exact: true }).click()
  await plexo.page.getByRole('menuitemradio', { name: '简体中文 (test)', exact: true }).click()
  return dialog
}

async function savedLanguage(plexo: PlexoApp): Promise<string> {
  const settings = JSON.parse(
    await readFile(join(plexo.dirs.userData, 'app-settings.json'), 'utf8')
  ) as { language: string }
  return settings.language
}

/** Plexo Babak has no updater, so the main process's language is checked through
 * the saved setting and the renderer's own translated settings dialog instead. */
async function expectMainLanguage(plexo: PlexoApp, language: 'en' | 'zh-CN'): Promise<void> {
  expect(await savedLanguage(plexo)).toBe(language)
}

test.describe('language switching @smoke', () => {
  // Share one isolated build rather than rebuilding it in each parallel worker.
  test.describe.configure({ mode: 'default' })

  test('Cancel discards a drafted language without changing either process or disk', async ({
    plexo
  }) => {
    const dialog = await chooseChinese(plexo)
    expect(await plexo.page.evaluate(() => document.documentElement.lang)).toBe('en')
    expect(await savedLanguage(plexo)).toBe('en')
    await expectMainLanguage(plexo, 'en')
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
    await expect(dialog).toBeHidden()
    expect(await plexo.page.evaluate(() => document.documentElement.lang)).toBe('en')
    expect(await savedLanguage(plexo)).toBe('en')
    await expectMainLanguage(plexo, 'en')
    await plexo.page.getByRole('button', { name: 'Settings', exact: true }).click()
    await expect(dialog.getByRole('button', { name: 'Language', exact: true })).toHaveText(
      'English'
    )
  })

  test('Save applies translations in both processes and restores them after restart', async ({
    plexo
  }) => {
    const dialog = await chooseChinese(plexo)
    await dialog.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(dialog).toBeHidden()
    expect(await plexo.page.evaluate(() => document.documentElement.lang)).toBe('zh-CN')
    expect(await savedLanguage(plexo)).toBe('zh-CN')
    await expectMainLanguage(plexo, 'zh-CN')
    await plexo.page.getByRole('button', { name: 'Settings', exact: true }).click()
    await expect(dialog.getByRole('heading', { name: '语言 (test)', exact: true })).toBeVisible()
    // This key is intentionally absent from the partial fixture locale.
    await expect(
      dialog.getByText('Applies on Save. Currently covers menus, update dialogs and notifications.')
    ).toBeVisible()
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()

    await plexo.relaunch()
    expect(await plexo.page.evaluate(() => window.plexo.initialState.language)).toBe('zh-CN')
    expect(await plexo.page.evaluate(() => document.documentElement.lang)).toBe('zh-CN')
    await expectMainLanguage(plexo, 'zh-CN')
    await plexo.page.getByRole('button', { name: 'Settings', exact: true }).click()
    await expect(plexo.page.getByRole('button', { name: '语言 (test)', exact: true })).toHaveText(
      '简体中文 (test)'
    )
  })

  test('failed Save preserves both languages and the draft can be retried', async ({ plexo }) => {
    const dialog = await chooseChinese(plexo)
    // Make the atomic settings write fail on every OS, without relying on permission bits.
    const temporaryPath = join(
      plexo.dirs.userData,
      `app-settings.json.${plexo.electronApp.process().pid}.tmp`
    )
    await mkdir(temporaryPath)
    try {
      await dialog.getByRole('button', { name: 'Save', exact: true }).click()
      await expect(dialog.getByRole('alert')).toBeVisible()
      await expect(dialog.getByRole('button', { name: 'Save', exact: true })).toBeEnabled()
      expect(await plexo.page.evaluate(() => document.documentElement.lang)).toBe('en')
      expect(await savedLanguage(plexo)).toBe('en')
      await expectMainLanguage(plexo, 'en')
      await expect(dialog.getByRole('button', { name: 'Language', exact: true })).toHaveText(
        '简体中文 (test)'
      )
    } finally {
      await rm(temporaryPath, { recursive: true, force: true })
    }

    await dialog.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(dialog).toBeHidden()
    expect(await savedLanguage(plexo)).toBe('zh-CN')
    expect(await plexo.page.evaluate(() => document.documentElement.lang)).toBe('zh-CN')
    await expectMainLanguage(plexo, 'zh-CN')
  })
})
