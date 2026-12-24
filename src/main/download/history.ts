import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import { app } from 'electron'
import type { FinishedDownload } from '../../shared/types'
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
    typeof value.completedAt === 'number'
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
