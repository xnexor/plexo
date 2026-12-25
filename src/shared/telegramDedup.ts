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
  /** A `.plexo` staging file in the destination: its name is taken at any size. */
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

/** The items still needing a download: anything already downloading or finished — by file
 * id, by message, or by the same file name and size forwarded again — and repeat copies
 * within the list itself are hidden. This one predicate both renders the list and tells
 * auto-paging when it has reached undownloaded media. It is only the dialog's view: the
 * download manager refuses duplicates again at start, against history, its permanent
 * download ledger and the destination folder, so a stale list can never queue a second
 * copy. The list is fed the ledger too — seeded from history and the destination
 * folder before it loads, and never pruned when a file or its whole folder moves
 * away — so a file downloaded before the ledger existed, fallen out of the capped
 * history, or deleted since is not offered as new in the first place. */
export function newTelegramMediaItems(
  items: TelegramMediaItem[],
  entries: readonly (FinishedDownload | DownloadState | TelegramDownloadedEntry)[]
): TelegramMediaItem[] {
  const taken = new Set<string>()
  const unfinishedNames = new Set<string>()
  for (const entry of entries) {
    if (entry.kind !== 'telegram') continue
    for (const key of telegramIdentityKeys(entry)) taken.add(key)
    if ('unfinished' in entry && entry.unfinished) {
      unfinishedNames.add(canonicalName(entry.fileName))
    }
  }
  const seen = new Set<string>()
  return items.filter((item) => {
    if (unfinishedNames.has(canonicalName(item.fileName))) return false
    const keys = telegramIdentityKeys(itemIdentity(item))
    if (keys.some((key) => taken.has(key) || seen.has(key))) return false
    for (const key of keys) seen.add(key)
    return true
  })
}

/** The items already downloaded (or unfinished in the destination), by the same
 * identities `newTelegramMediaItems` hides. Saved Messages shows these only under
 * its explicit "Show downloaded" choice, where ticking one is the user's deliberate
 * re-download. Repeat copies within the list itself are not counted here. */
export function downloadedTelegramMediaItems(
  items: TelegramMediaItem[],
  entries: readonly (FinishedDownload | DownloadState | TelegramDownloadedEntry)[]
): TelegramMediaItem[] {
  const taken = new Set<string>()
  const unfinishedNames = new Set<string>()
  for (const entry of entries) {
    if (entry.kind !== 'telegram') continue
    for (const key of telegramIdentityKeys(entry)) taken.add(key)
    if ('unfinished' in entry && entry.unfinished) {
      unfinishedNames.add(canonicalName(entry.fileName))
    }
  }
  return items.filter(
    (item) =>
      unfinishedNames.has(canonicalName(item.fileName)) ||
      telegramIdentityKeys(itemIdentity(item)).some((key) => taken.has(key))
  )
}
