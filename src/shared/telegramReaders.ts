/** How many Telegram connections (readers) one download may run at once, all over the
 * one proxy route. 8 is the default — upstream FinchFetch's fixed count; 12 measured faster
 * (2026-12-20: 8 gave ~1.2 MB/s, 12 gave ~1.6 MB/s, 16 no better) but the extra parallel
 * senders amplify session churn on a fragile route, so 12/16 stay opt-in and 4 is the
 * calm setting for fragile networks. */
export const TELEGRAM_READER_COUNTS = [4, 8, 12, 16] as const
export type TelegramReaderCount = (typeof TELEGRAM_READER_COUNTS)[number]
export const DEFAULT_TELEGRAM_READER_COUNT: TelegramReaderCount = 8

/** The saved count, or nothing when it isn't one of the choices — a hand-edited or
 * older settings file then falls back to the default instead of breaking downloads. */
export function sanitizeTelegramReaderCount(value: unknown): TelegramReaderCount | undefined {
  return (TELEGRAM_READER_COUNTS as readonly unknown[]).includes(value)
    ? (value as TelegramReaderCount)
    : undefined
}

/** Readers a download should have now: the chosen count, bounded by the blocks left;
 * a photo (unknown size) always runs one reader to its end. */
export function telegramReaderPoolSize(
  chosen: TelegramReaderCount | undefined,
  incompleteBlocks: number,
  photo: boolean
): number {
  if (incompleteBlocks === 0) return 0
  if (photo) return 1
  return Math.min(chosen ?? DEFAULT_TELEGRAM_READER_COUNT, incompleteBlocks)
}
