import { copyFile, readFile, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { app } from 'electron'
import type { FinishedDownload, TelegramDownloadedEntry } from '../../shared/types'
import { readJson, updateJson } from '../jsonFile'
import { stagingBaseName } from './staging'

// Finished downloads, newest first: what the window lists under Finished. A download moves here
// once it completes, leaving its work units behind (tens of thousands of them for a large file,
// none of any use once it's done), so a long history costs launch nothing.

// ponytail: a fixed cap, oldest dropped; a setting if anyone wants more than this kept.
const MAX_ENTRIES = 500

/**
 * A short-lived seed cache, per destination folder. Queueing a whole Saved
 * Messages backlog starts downloads one after another, and every start seeds
 * first; without this each start would re-stat the destination folder and
 * rewrite the ledger. Any new history or ledger record invalidates it, so a
 * file that finishes mid-batch is never offered again from a stale seed.
 */
const SEED_CACHE_MS = 60_000
const seedCache = new Map<
  string,
  { at: number; folderStamp: string; entries: TelegramDownloadedEntry[] }
>()

/** Identity of the destination folder itself. Moving the whole folder away and
 * recreating an empty one at the same path — or adding/removing a file in it —
 * changes this, so a cached seed never describes a folder that is no longer
 * there. */
async function folderStamp(destinationDir: string): Promise<string> {
  const info = await stat(destinationDir).catch(() => null)
  return info ? `${info.ino}:${info.mtimeMs}:${info.size}` : 'missing'
}

function invalidateSeedCache(): void {
  seedCache.clear()
}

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
  invalidateSeedCache()
  return updateJson(historyPath(), (current) =>
    [kept, ...entriesOf(current).filter((other) => other.id !== entry.id)].slice(0, MAX_ENTRIES)
  ).finally(invalidateSeedCache)
}

/** Forgets the entries with these ids; none given, every one. The files themselves stay. */
export function removeFromHistory(ids?: string[]): Promise<void> {
  invalidateSeedCache()
  return updateJson(historyPath(), (current) =>
    ids ? entriesOf(current).filter((entry) => !ids.includes(entry.id)) : []
  ).finally(invalidateSeedCache)
}

/** One Telegram download that finished, kept for duplicate detection alone. History is
 * capped (MAX_ENTRIES) and can be cleared, so it cannot be the only memory of what was
 * downloaded: with more finished files than the cap, the oldest fell out of history and
 * the Saved Messages browser offered them as new again.
 *
 * This ledger is the app's own permanent notebook, in userData beside history and
 * settings — never in the destination folder. It is not capped, survives clearing the
 * finished list, and a record is never forgotten: deleting the file, moving it or the
 * whole download folder to another disk, emptying the destination, or pointing FinchFetch
 * at a new empty folder changes nothing here. Seeding only adds records. The one way
 * to download a recorded file again is the user's explicit choice ("Show downloaded"
 * in Saved Messages, ticking that row), which starts it with `allowRedownload`. */
export interface TelegramLedgerEntry {
  url: string
  fileId?: string
  fileName: string
  totalBytes: number
  bytesDownloaded: number
  destinationPath: string
  completedAt: number
  /** A staging file (`.finchfetch`, or `.plexo` from before the rename), written by an earlier build seeding. An unfinished download is
   * not a download: such a record is honoured only while its staging file is still
   * in the destination, and seeding no longer writes new ones (it reports them to
   * the Saved list transiently instead). Kept in the file, never deleted, so a
   * migration loses nothing. */
  unfinished?: boolean
  /** Written by seeding (from history or the destination folder), not by a download
   * finishing here. Provenance only: a seeded record is as permanent as any other. */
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

/** Records a finished download permanently. An exact re-download to the same path
 * refreshes its own record; every other record is kept, however similar — a record
 * is never dropped to make room for a newer one. */
/** A ledger file that no longer parses (hand-edited, a torn write from another
 * version) is copied aside before anything overwrites it, so its records are never
 * silently lost; seeding then rebuilds a valid ledger from history and the folder. */
async function preserveCorruptLedger(): Promise<void> {
  const raw = await readFile(ledgerPath(), 'utf-8').catch(() => null)
  if (raw === null) return
  try {
    if (Array.isArray(JSON.parse(raw))) return
  } catch {
    // Falls through to the copy below.
  }
  await copyFile(ledgerPath(), `${ledgerPath()}.corrupt-${Date.now()}`).catch(() => {})
}

export async function addToTelegramLedger(entry: TelegramLedgerEntry): Promise<void> {
  invalidateSeedCache()
  await preserveCorruptLedger()
  return updateJson(ledgerPath(), (current) => {
    // Malformed entries are kept as they are: a record this version cannot read is
    // still a record, and dropping it would forget a download.
    const kept: unknown[] = Array.isArray(current) ? [...current] : []
    const same = kept.findIndex(
      (other) =>
        isLedgerEntry(other) &&
        other.url === entry.url &&
        other.destinationPath === entry.destinationPath
    )
    if (same >= 0) kept[same] = entry
    else kept.unshift(entry)
    return kept
  }).finally(invalidateSeedCache)
}

/** Seeds the permanent ledger from what is already known — every finished Telegram
 * download in history, whether or not its file is still there, and every completed
 * file sitting in the destination folder — then returns every permanent record, for
 * the Saved Messages list to hide and the manager to refuse. This is what recognises
 * downloads from before the ledger existed (an earlier build only wrote it when a download
 * finished, so an upgraded install with a full destination folder had no ledger at
 * all and the list offered the old batches as new again, even though the manager
 * refused them at start), and it migrates an earlier build ledger, history and folder
 * records without losing any of them.
 *
 * Seeding only reads the user's files and only adds records: nothing is moved or
 * deleted, history and settings are untouched, no record is pruned because its file
 * is gone, and running it again merges into the same entries instead of duplicating
 * them. A destination file is recognised by name and size (a photo by its
 * message-derived name, a `name (1)` copy as the file it duplicates); same name with
 * a different known size is a different file and stays downloadable. A staging file is not a download, so it is reported transiently — it hides its name
 * at any size while it sits in the destination, and is never written into the
 * permanent ledger. The ledger file is written even when there is nothing to seed,
 * so opening Saved Messages always leaves it in userData. */
const seedInFlight = new Map<string, Promise<TelegramDownloadedEntry[]>>()

/** Concurrent seeds of one folder (a batch starting at once, each start seeding
 * first) share a single scan instead of stat-ing the whole folder per download. */
export async function seedTelegramLedger(
  destinationDir: string
): Promise<TelegramDownloadedEntry[]> {
  const stamp = await folderStamp(destinationDir)
  const cached = seedCache.get(destinationDir)
  if (cached && cached.folderStamp === stamp && Date.now() - cached.at < SEED_CACHE_MS) {
    return cached.entries
  }
  const running = seedInFlight.get(destinationDir)
  if (running) return running
  const seeding = seedTelegramLedgerOnce(destinationDir)
    .then(async (entries) => {
      seedCache.set(destinationDir, {
        at: Date.now(),
        folderStamp: await folderStamp(destinationDir),
        entries
      })
      return entries
    })
    .finally(() => {
      if (seedInFlight.get(destinationDir) === seeding) seedInFlight.delete(destinationDir)
    })
  seedInFlight.set(destinationDir, seeding)
  return seeding
}

async function seedTelegramLedgerOnce(destinationDir: string): Promise<TelegramDownloadedEntry[]> {
  const history = await listHistory().catch(() => [] as FinishedDownload[])

  const candidates: TelegramLedgerEntry[] = []
  for (const entry of history) {
    if (entry.kind !== 'telegram') continue
    // Migrated whether or not the file is still there: history is a record of a
    // download that happened, and the permanent ledger keeps it after the folder
    // moves away and after history's own cap or clearing forgets it.
    const present = await stat(entry.destinationPath).catch(() => null)
    candidates.push({
      url: entry.url,
      fileId: entry.fileId,
      fileName: entry.fileName,
      totalBytes: entry.totalBytes,
      bytesDownloaded: entry.bytesDownloaded,
      destinationPath: entry.destinationPath,
      completedAt: entry.completedAt ?? present?.mtimeMs ?? entry.startedAt,
      seeded: true
    })
  }

  const names = await readdir(destinationDir).catch(() => [] as string[])
  const unfinished: TelegramLedgerEntry[] = []
  const scanned = await Promise.all(
    names.sort().map(async (name) => {
      const destinationPath = join(destinationDir, name)
      const present = await stat(destinationPath).catch(() => null)
      if (!present?.isFile()) return undefined
      const stagingBase = stagingBaseName(name)
      if (stagingBase !== null) {
        unfinished.push({
          url: `telegram://destination/${encodeURIComponent(destinationPath)}`,
          fileName: stagingBase,
          totalBytes: present.size,
          bytesDownloaded: present.size,
          destinationPath,
          completedAt: Math.round(present.mtimeMs),
          unfinished: true,
          seeded: true
        })
        return undefined
      }
      if (present.size === 0) return undefined
      return {
        url: `telegram://destination/${encodeURIComponent(destinationPath)}`,
        fileName: name,
        totalBytes: present.size,
        bytesDownloaded: present.size,
        destinationPath,
        completedAt: Math.round(present.mtimeMs),
        seeded: true
      } satisfies TelegramLedgerEntry
    })
  )
  for (const entry of scanned) if (entry) candidates.push(entry)

  await preserveCorruptLedger()
  let merged: TelegramLedgerEntry[] = []
  await updateJson(ledgerPath(), (raw) => {
    // Malformed entries ride along untouched (see addToTelegramLedger).
    const kept: unknown[] = Array.isArray(raw) ? [...raw] : []
    for (const candidate of candidates) {
      const samePath = kept.findIndex(
        (entry) =>
          isLedgerEntry(entry) &&
          entry.destinationPath === candidate.destinationPath &&
          !entry.unfinished
      )
      if (samePath >= 0) {
        // The same file seeded from the folder and known from history: keep the real
        // Telegram identity over the folder's synthetic one. Nothing else about the
        // existing record changes, and no record is removed.
        const existing = kept[samePath] as TelegramLedgerEntry
        if (
          existing.url.startsWith('telegram://destination/') &&
          candidate.url.startsWith('telegram://saved-messages/')
        ) {
          kept[samePath] = candidate
        }
        continue
      }
      kept.push(candidate)
    }
    merged = kept.filter(isLedgerEntry)
    return kept
  })

  // Every permanent record is reported, wherever its file is now. Unfinished
  // records — transient ones from this scan, and any an earlier build wrote into the file —
  // are reported only while their staging file is still in place.
  const reported: TelegramLedgerEntry[] = []
  for (const entry of merged) {
    if (!entry.unfinished) {
      reported.push(entry)
      continue
    }
    const present = await stat(entry.destinationPath).catch(() => null)
    if (present?.isFile()) reported.push(entry)
  }
  for (const entry of unfinished) {
    if (!reported.some((other) => other.destinationPath === entry.destinationPath)) {
      reported.push(entry)
    }
  }
  return reported.map((entry) => ({ ...entry, kind: 'telegram' as const }))
}
