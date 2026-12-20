import { expect, test } from '@playwright/test'
import { telegramRetryWaitMs } from '../src/main/download/telegramTransfer'

// A reader whose Telegram connection dropped waits before taking its block again:
// doubling from a second, capped at thirty, jittered so readers that fell together
// don't all reconnect in the same instant.

test.describe('telegram retry wait', () => {
  test('doubles from a second and caps at thirty', () => {
    for (const [failures, base] of [
      [1, 1_000],
      [2, 2_000],
      [3, 4_000],
      [5, 16_000],
      [6, 30_000],
      [12, 30_000]
    ] as const) {
      const wait = telegramRetryWaitMs(failures)
      expect(wait).toBeGreaterThanOrEqual(base * 0.8)
      expect(wait).toBeLessThanOrEqual(base * 1.2)
    }
  })

  test('never waits a negative or zero time', () => {
    expect(telegramRetryWaitMs(0)).toBeGreaterThan(0)
  })
})
