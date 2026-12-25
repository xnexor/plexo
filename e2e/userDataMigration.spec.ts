import { expect, test } from '@playwright/test'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { migrateLegacyUserData } from '../src/main/userDataMigration'

// First launch after the rename: copy the pre-rename app-data folder into
// FinchFetch's, once, never overwriting and never moving the original.
test.describe('legacy user-data migration @smoke', () => {
  test('copies settings, ledger and session, leaves the legacy folder untouched', () => {
    const root = test.info().outputPath('migration')
    const appData = join(root, 'appData')
    const legacy = join(appData, 'Plexo Babak')
    const userData = join(appData, 'FinchFetch')
    mkdirSync(join(legacy, 'downloads'), { recursive: true })
    writeFileSync(join(legacy, 'app-settings.json'), '{"destinationDir":"D:/Downloads"}')
    writeFileSync(join(legacy, 'telegram-downloaded.json'), '[{"fileName":"saved-0.mp4"}]')
    writeFileSync(join(legacy, 'telegram-auth.json'), '{"sealed":true}')
    writeFileSync(join(legacy, 'downloads', 'queue.json'), '[]')

    const result = migrateLegacyUserData(appData, userData)
    expect(result.copiedFrom).toBe(legacy)
    expect(readFileSync(join(userData, 'telegram-downloaded.json'), 'utf-8')).toContain(
      'saved-0.mp4'
    )
    expect(existsSync(join(userData, 'downloads', 'queue.json'))).toBe(true)
    // Copy, never move: rollback to the old build keeps working.
    expect(existsSync(join(legacy, 'telegram-downloaded.json'))).toBe(true)

    // Once only: a second launch does not resurrect or overwrite anything.
    writeFileSync(join(userData, 'app-settings.json'), '{"destinationDir":"E:/Elsewhere"}')
    expect(migrateLegacyUserData(appData, userData)).toEqual({ skipped: 'already-done' })
    expect(readFileSync(join(userData, 'app-settings.json'), 'utf-8')).toContain('Elsewhere')
  })

  test('existing FinchFetch state is never merged with or overwritten by legacy data', () => {
    const root = test.info().outputPath('migration-existing')
    const appData = join(root, 'appData')
    const legacy = join(appData, 'plexo-babak')
    const userData = join(appData, 'FinchFetch')
    mkdirSync(legacy, { recursive: true })
    mkdirSync(userData, { recursive: true })
    writeFileSync(join(legacy, 'telegram-downloaded.json'), '[{"fileName":"old.mp4"}]')
    writeFileSync(join(userData, 'telegram-downloaded.json'), '[{"fileName":"new.mp4"}]')

    expect(migrateLegacyUserData(appData, userData)).toEqual({ skipped: 'existing-state' })
    expect(readFileSync(join(userData, 'telegram-downloaded.json'), 'utf-8')).toContain('new.mp4')
  })

  test('no legacy data is a clean first run', () => {
    const root = test.info().outputPath('migration-none')
    const appData = join(root, 'appData')
    mkdirSync(appData, { recursive: true })
    expect(migrateLegacyUserData(appData, join(appData, 'FinchFetch'))).toEqual({
      skipped: 'no-legacy-data'
    })
  })
})
