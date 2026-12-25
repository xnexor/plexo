import type {
  DownloadState,
  FinishedDownload,
  TelegramDownloadedEntry,
  TelegramMediaItem
} from './types'

/** The identities one Telegram file can be recognised by, strongest first: Telegram's own
 * file id (the same across forwards of the same media), the Saved Messages message it was
 * downloaded from, and — for entries saved before file ids were kept — its name and size.
 * A photo's size is unknown ahead of its download (totalBytes 0), so a photo forwarded
 * under a new message has neither the old message nor a name/size match: only its file id
 * recognises it. Its generated name does encode the message id, though, so an entry kept
 * under that name is recognised even if its url was saved in another shape. */
export interface TelegramIdentity {
  url?: string
  fileId?: string
  fileName: string
  totalBytes: number
  bytesDownloaded?: number
  /** A staging file in the destination: its name is taken at any size. */
  unfinished?: boolean
}

/** `name (1).mp4` is what a duplicate download was saved as; the file it duplicates is
 * `name.mp4`, so both names identify the same download. */
function canonicalName(fileName: string): string {
  return fileName.replace(/ \(\d+\)(\.[^.]+)?$/, '$1')
}

export function telegramIdentityKeys(identity: TelegramIdentity): string[] {
  const keys: string[] = []
  if (identity.fileId) keys.push(`file:${identity.fileId}`)
  if (identity.url) keys.push(`url:${identity.url}`)
  const size = identity.totalBytes > 0 ? identity.totalBytes : (identity.bytesDownloaded ?? 0)
  if (size > 0) {
    keys.push(`name-size:${identity.fileName}\0${size}`)
    const canonical = canonicalName(identity.fileName)
    if (canonical !== identity.fileName) keys.push(`name-size:${canonical}\0${size}`)
  }
  if (/^photo_\d+\.jpg$/i.test(identity.fileName)) keys.push(`photo-name:${identity.fileName}`)
  return keys
}

function itemIdentity(item: TelegramMediaItem): TelegramIdentity {
  return {
    url: `telegram://saved-messages/${item.messageId}`,
    fileId: item.fileId,
    fileName: item.fileName,
    totalBytes: item.totalBytes
  }
}

export interface TelegramMediaPartition {
  /** Undownloaded items, repeat copies within the list itself hidden. */
  newItems: TelegramMediaItem[]
  /** Message ids already downloaded (or unfinished in the destination). */
  downloadedIds: Set<number>
}

/**
 * Classifies Saved Messages items against everything already known — history,
 * the running queue and the permanent ledger — in one pass, however many
 * pages the scan feeds it. The known identities are indexed once; each item
 * is then checked against that index and against the items already seen, so
 * scanning a large Saved Messages stays linear instead of re-checking the
 * whole list after every page.
 *
 * This is only the dialog's view: the download manager refuses duplicates
 * again at start, against history, its permanent download ledger and the
 * destination folder, so a stale list can never queue a second copy. The list
 * is fed the ledger too — seeded from history and the destination folder
 * before it loads, and never pruned when a file or its whole folder moves
 * away — so a file downloaded before the ledger existed, fallen out of the
 * capped history, or deleted since is not offered as new in the first place.
 */
export class TelegramMediaClassifier {
  private readonly taken = new Set<string>()
  private readonly unfinishedNames = new Set<string>()
  private readonly seen = new Set<string>()
  readonly newItems: TelegramMediaItem[] = []
  readonly downloadedIds = new Set<number>()

  constructor(entries: readonly (FinishedDownload | DownloadState | TelegramDownloadedEntry)[]) {
    for (const entry of entries) {
      if (entry.kind !== 'telegram') continue
      for (const key of telegramIdentityKeys(entry)) this.taken.add(key)
      if ('unfinished' in entry && entry.unfinished) {
        this.unfinishedNames.add(canonicalName(entry.fileName))
      }
    }
  }

  /** Feeds one page (or any batch) of items; returns how many were new. */
  add(items: readonly TelegramMediaItem[]): number {
    let added = 0
    for (const item of items) {
      const keys = telegramIdentityKeys(itemIdentity(item))
      if (
        this.unfinishedNames.has(canonicalName(item.fileName)) ||
        keys.some((key) => this.taken.has(key))
      ) {
        this.downloadedIds.add(item.messageId)
        continue
      }
      if (keys.some((key) => this.seen.has(key))) continue
      for (const key of keys) this.seen.add(key)
      this.newItems.push(item)
      added += 1
    }
    return added
  }

  partition(): TelegramMediaPartition {
    return { newItems: this.newItems, downloadedIds: this.downloadedIds }
  }
}

export function partitionTelegramMediaItems(
  items: TelegramMediaItem[],
  entries: readonly (FinishedDownload | DownloadState | TelegramDownloadedEntry)[]
): TelegramMediaPartition {
  const classifier = new TelegramMediaClassifier(entries)
  classifier.add(items)
  return classifier.partition()
}

/** The items still needing a download: anything already downloading or finished — by file
 * id, by message, or by the same file name and size forwarded again — and repeat copies
 * within the list itself are hidden. */
export function newTelegramMediaItems(
  items: TelegramMediaItem[],
  entries: readonly (FinishedDownload | DownloadState | TelegramDownloadedEntry)[]
): TelegramMediaItem[] {
  return partitionTelegramMediaItems(items, entries).newItems
}

/** The items already downloaded (or unfinished in the destination), by the same
 * identities `newTelegramMediaItems` hides. Saved Messages shows these only under
 * its explicit "Show downloaded" choice, where ticking one is the user's deliberate
 * re-download. Repeat copies within the list itself are not counted here. */
export function downloadedTelegramMediaItems(
  items: TelegramMediaItem[],
  entries: readonly (FinishedDownload | DownloadState | TelegramDownloadedEntry)[]
): TelegramMediaItem[] {
  const { downloadedIds } = partitionTelegramMediaItems(items, entries)
  return items.filter((item) => downloadedIds.has(item.messageId))
}
