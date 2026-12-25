/** The suffix on an unfinished download beside its final destination. */
export const STAGING_SUFFIX = '.finchfetch'

/**
 * The pre-FinchFetch suffix. It is recognised wherever an existing partial file
 * could otherwise be mistaken for a new download, but never written again.
 */
export const LEGACY_STAGING_SUFFIX = '.plexo'

export const STAGING_SUFFIXES = [STAGING_SUFFIX, LEGACY_STAGING_SUFFIX] as const

/** The final file name a staging file or folder belongs to, or null when `name`
 * is not a staging name. Matching is case-insensitive, as filesystems often are. */
export function stagingBaseName(name: string): string | null {
  const lower = name.toLowerCase()
  for (const suffix of STAGING_SUFFIXES) {
    if (lower.endsWith(suffix)) return name.slice(0, -suffix.length)
  }
  return null
}

export function isStagingName(name: string): boolean {
  return stagingBaseName(name) !== null
}
