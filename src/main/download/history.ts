import { readdir, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { app } from 'electron'
import { telegramIdentityKeys } from '../../shared/telegramDedup'
import type { FinishedDownload, TelegramDownloadedEntry } from '../../shared/types'
import { readJson, updateJson } from '../jsonFile'

// Finished downloads, newest first: what the window lists under Finished. A download moves here
// once it completes, leaving its work units behind (tens of thousands of them for a large file,
// none of any use once it's done), so a long history costs launch nothing.

// ponytail: a fixed cap, oldest dropped; a setting if anyone wants more than this kept.
const MAX_ENTRIES = 500

function historyPath(): string {
  return join(app.getPath('userData'), 'history.json')
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** The file may be hand-edited or from another version: an entry is kept only if it has what the
 * window reads off every entry, and anything else malformed is dropped rather than shown. */
function isEntry(value: unknown): value is FinishedDownload {
  if (!isRecord(value)) return false
  return (
    typeof value.id === 'string' &&
    (value.kind === 'http' ||
      value.kind === 'torrent' ||
      value.kind === 'telegram' ||
      value.kind === 'nzb') &&
    typeof value.url === 'string' &&
    typeof value.fileName === 'string' &&
    typeof value.destinationPath === 'string' &&
    typeof value.totalBytes === 'number' &&
    typeof value.bytesDownloaded === 'number' &&
    typeof value.startedAt === 'number' &&
    typeof value.completedAt === 'number' &&
    typeof value.unitsWritten === 'number' &&
    Array.isArray(value.networks) &&
    value.networks.every(isRecord)
  )
}

function entriesOf(parsed: unknown): FinishedDownload[] {
  return Array.isArray(parsed) ? parsed.filter(isEntry) : []
}

/** Every finished download, newest first, each marked `missing` when its file is gone. */
export async function listHistory(): Promise<FinishedDownload[]> {
  const entries = entriesOf(await readJson(historyPath()).catch(() => undefined))
  return Promise.all(
    entries.map(async (entry) => ({
      ...entry,
      missing: !(await stat(entry.destinationPath).then(
        () => true,
        () => false
      ))
    }))
  )
}

/** One finished download, its file checked alone rather than every entry's. */
export async function findInHistory(id: string): Promise<FinishedDownload | undefined> {
  const entry = entriesOf(await readJson(historyPath()).catch(() => undefined)).find(
    (other) => other.id === id
  )
  if (!entry) return undefined
  const missing = !(await stat(entry.destinationPath).then(
    () => true,
    () => false
  ))
  return { ...entry, missing }
}

export function addToHistory(entry: FinishedDownload): Promise<void> {
  const { missing: omitted, ...kept } = entry
  void omitted
  return updateJson(historyPath(), (current) =>
    [kept, ...entriesOf(current).filter((other) => other.id !== entry.id)].slice(0, MAX_ENTRIES)
  )
}

/** Forgets the entries with these ids; none given, every one. The files themselves stay. */
export function removeFromHistory(ids?: string[]): Promise<void> {
  return updateJson(historyPath(), (current) =>
    ids ? entriesOf(current).filter((entry) => !ids.includes(entry.id)) : []
  )
}

/** One Telegram download that finished, kept for duplicate detection alone. History is
 * capped (MAX_ENTRIES) and can be cleared, so it cannot be the only memory of what was
 * downloaded: with more finished files than the cap, the oldest fell out of history and
 * the Saved Messages browser offered them as new again. This ledger is not capped and
 * survives clearing the finished list; the manager only honours an entry while its file
 * is still where it was saved, so deleting the file makes a deliberate re-download
 * possible again. */
export interface TelegramLedgerEntry {
  url: string
  fileId?: string
  fileName: string
  totalBytes: number
  bytesDownloaded: number
  destinationPath: string
  completedAt: number
  /** A `.plexo` staging file seeded from the destination: taken at any size. */
  unfinished?: boolean
  /** Written by seeding (from history or the destination folder), not by a download
   * finishing here: dropped again once its file is gone, so deleting the file makes
   * the item new again and re-seeding a reconnected folder restores it. */
  seeded?: boolean
}

function ledgerPath(): string {
  return join(app.getPath('userData'), 'telegram-downloaded.json')
}

function isLedgerEntry(value: unknown): value is TelegramLedgerEntry {
  if (!isRecord(value)) return false
  return (
    typeof value.url === 'string' &&
    (value.fileId === undefined || typeof value.fileId === 'string') &&
    typeof value.fileName === 'string' &&
    typeof value.totalBytes === 'number' &&
    typeof value.bytesDownloaded === 'number' &&
    typeof value.destinationPath === 'string' &&
    typeof value.completedAt === 'number' &&
    (value.unfinished === undefined || typeof value.unfinished === 'boolean') &&
    (value.seeded === undefined || typeof value.seeded === 'boolean')
  )
}

export async function listTelegramLedger(): Promise<TelegramLedgerEntry[]> {
  const parsed = await readJson(ledgerPath()).catch(() => undefined)
  return Array.isArray(parsed) ? parsed.filter(isLedgerEntry) : []
}

export function addToTelegramLedger(entry: TelegramLedgerEntry): Promise<void> {
  return updateJson(ledgerPath(), (current) => {
    const kept = (Array.isArray(current) ? current.filter(isLedgerEntry) : []).filter(
      (other) =>
        other.url !== entry.url &&
        (entry.fileId === undefined || other.fileId !== entry.fileId) &&
        other.destinationPath !== entry.destinationPath
    )
    return [entry, ...kept]
  })
}

/** Seeds the dedup ledger from what is already here — finished Telegram downloads in
 * history whose file is still present, and every file sitting in the destination
 * folder — then returns the ledger entries whose file is still present, for the Saved
 * Messages list to hide. This is what recognises downloads from before the ledger
 * existed (babak.20 only wrote it when a download finished, so an upgraded install
 * with a full destination folder had no ledger at all and the list offered the old
 * batches as new again, even though the manager refused them at start).
 *
 * Seeding only reads the user's files: nothing is moved or deleted, history and
 * settings are untouched, and running it again merges into the same entries instead
 * of duplicating them. A destination file is recognised by name and size (a photo by
 * its message-derived name, a `.plexo` staging file by name at any size, a `name (1)`
 * copy as the file it duplicates); same name with a different known size is a
 * different file and stays downloadable. The ledger file is written even when there
 * is nothing to seed, so opening Saved Messages always leaves it in userData. */
export async function seedTelegramLedger(
  destinationDir: string
): Promise<TelegramDownloadedEntry[]> {
  const [history, current] = await Promise.all([
    listHistory().catch(() => [] as FinishedDownload[]),
    listTelegramLedger()
  ])

  const candidates: TelegramLedgerEntry[] = []
  for (const entry of history) {
    if (entry.kind !== 'telegram' || entry.missing) continue
    const present = await stat(entry.destinationPath).catch(() => null)
    if (!present?.isFile() || present.size === 0) continue
    candidates.push({
      url: entry.url,
      fileId: entry.fileId,
      fileName: entry.fileName,
      totalBytes: entry.totalBytes,
      bytesDownloaded: entry.bytesDownloaded,
      destinationPath: entry.destinationPath,
      completedAt: entry.completedAt ?? present.mtimeMs,
      seeded: true
    })
  }

  const names = await readdir(destinationDir).catch(() => [] as string[])
  const scanned = await Promise.all(
    names.sort().map(async (name) => {
      const destinationPath = join(destinationDir, name)
      const present = await stat(destinationPath).catch(() => null)
      if (!present?.isFile()) return undefined
      const unfinished = name.toLowerCase().endsWith('.plexo')
      if (!unfinished && present.size === 0) return undefined
      return {
        url: `telegram://destination/${encodeURIComponent(destinationPath)}`,
        fileName: unfinished ? name.slice(0, -'.plexo'.length) : name,
        totalBytes: present.size,
        bytesDownloaded: present.size,
        destinationPath,
        completedAt: Math.round(present.mtimeMs),
        ...(unfinished && { unfinished: true }),
        seeded: true
      } satisfies TelegramLedgerEntry
    })
  )
  for (const entry of scanned) if (entry) candidates.push(entry)

  // Seeded entries whose file has gone are forgotten (a deliberate re-download is
  // possible again); one whose folder itself is unreachable is kept, and re-seeding
  // when it reconnects restores anything pruned meanwhile.
  const goneSeeded = new Set<string>()
  await Promise.all(
    current
      .filter((entry) => entry.seeded)
      .map(async (entry) => {
        if (await stat(entry.destinationPath).catch(() => null)) return
        const folder = await stat(dirname(entry.destinationPath)).catch(() => null)
        if (folder?.isDirectory()) goneSeeded.add(entry.destinationPath)
      })
  )

  let merged: TelegramLedgerEntry[] = []
  await updateJson(ledgerPath(), (raw) => {
    const kept = (Array.isArray(raw) ? raw.filter(isLedgerEntry) : []).filter(
      (entry) => !(entry.seeded && goneSeeded.has(entry.destinationPath))
    )
    for (const candidate of candidates) {
      const samePath = kept.findIndex(
        (entry) => entry.destinationPath === candidate.destinationPath
      )
      if (samePath >= 0) {
        // The same file seeded from the folder and known from history: keep the real
        // Telegram identity over the folder's synthetic one.
        const existing = kept[samePath]
        if (
          existing.url.startsWith('telegram://destination/') &&
          candidate.url.startsWith('telegram://saved-messages/')
        ) {
          kept[samePath] = candidate
        }
        continue
      }
      const keys = new Set(telegramIdentityKeys(candidate))
      const known = kept.some((entry) => telegramIdentityKeys(entry).some((key) => keys.has(key)))
      if (!known) kept.push(candidate)
    }
    merged = kept
    return kept
  })

  const present = await Promise.all(
    merged.map(async (entry) => {
      const file = await stat(entry.destinationPath).catch(() => null)
      return file?.isFile() && (entry.unfinished || file.size > 0) ? entry : undefined
    })
  )
  return present
    .filter((entry): entry is TelegramLedgerEntry => entry !== undefined)
    .map((entry) => ({ ...entry, kind: 'telegram' as const }))
}
