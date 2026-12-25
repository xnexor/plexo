import { cpSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * App-data folder names used before the FinchFetch rename. They appear here —
 * and only here — so an existing install keeps its settings, Telegram session,
 * history, queue manifests and permanent download ledger after upgrading.
 */
const LEGACY_USER_DATA_NAMES = ['Plexo Babak', 'plexo-babak'] as const

const MIGRATION_MARKER = '.finchfetch-legacy-migration-done'

/** State whose presence means FinchFetch already has a life of its own here. */
const KEY_STATE_FILES = [
  'app-settings.json',
  'history.json',
  'telegram-downloaded.json',
  'telegram-auth.json'
] as const

export interface LegacyMigrationResult {
  /** The legacy folder copied from, when a copy happened. */
  copiedFrom?: string
  /** Why nothing was copied, when that is the outcome. */
  skipped?: 'already-done' | 'existing-state' | 'no-legacy-data'
}

/**
 * Copies a pre-rename user-data folder into FinchFetch's, once.
 *
 * Copy, never move: the legacy folder is left exactly as it was, so going
 * back to the old build still works and a failed first launch loses nothing.
 * Existing FinchFetch files are never overwritten. If FinchFetch already has
 * key state of its own, nothing is copied at all — merging two ledgers or two
 * sessions by file copy would be guesswork. A marker records the attempt so
 * deleting state later does not resurrect the legacy copy on the next launch.
 */
export function migrateLegacyUserData(
  appDataDir: string,
  userDataDir: string
): LegacyMigrationResult {
  const marker = join(userDataDir, MIGRATION_MARKER)
  if (existsSync(marker)) return { skipped: 'already-done' }

  mkdirSync(userDataDir, { recursive: true })
  const finish = (result: LegacyMigrationResult): LegacyMigrationResult => {
    writeFileSync(
      marker,
      `${JSON.stringify({ at: new Date().toISOString(), ...result }, null, 2)}\n`,
      { mode: 0o600 }
    )
    return result
  }

  if (KEY_STATE_FILES.some((name) => existsSync(join(userDataDir, name)))) {
    return finish({ skipped: 'existing-state' })
  }

  const legacy = LEGACY_USER_DATA_NAMES.map((name) => join(appDataDir, name)).find((candidate) =>
    KEY_STATE_FILES.some((name) => existsSync(join(candidate, name)))
  )
  if (!legacy) return finish({ skipped: 'no-legacy-data' })

  cpSync(legacy, userDataDir, {
    recursive: true,
    force: false,
    errorOnExist: false,
    dereference: false
  })
  return finish({ copiedFrom: legacy })
}
