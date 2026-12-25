import { expect, test } from '@playwright/test'
import {
  AuthDeadError,
  AuthTransientError,
  handleFileAuthError,
  isAuthLossCode,
  Mutex,
  probeResultOf,
  restoreRetryDelayMs,
  SingleFlight
} from '../src/main/telegram/lifecycle'
import { SenderPool } from '../src/main/telegram/senderPool'

/**
 * The 2026-12-21 sign-out shape, as tests: a file-DC auth key died, five
 * readers reported it together, and the app cleared the whole session
 * without probing the main connection. These drive the primitives the
 * service is built on — the lifecycle mutex, the single-flight sign-out,
 * the shared sender pool, and the probe-before-sign-out recovery — with
 * fakes, since the real service needs Electron and a live Telegram.
 */

const tick = (ms = 0): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

test.describe('telegram lifecycle @smoke', () => {
  test('concurrent ready() rebuilds during a drop build exactly one client', async () => {
    const lifecycle = new Mutex()
    let connected = false
    let clientsBuilt = 0
    // The service's ready() shape: serialized, and only the first caller
    // through the mutex finds the client disconnected and rebuilds it.
    const ready = (): Promise<string> =>
      lifecycle.run(async () => {
        if (!connected) {
          clientsBuilt += 1
          await tick(20)
          connected = true
        }
        return 'client'
      })
    const results = await Promise.all([ready(), ready(), ready(), ready(), ready()])
    expect(results).toEqual(['client', 'client', 'client', 'client', 'client'])
    expect(clientsBuilt).toBe(1)
  })

  test('the mutex survives a throwing task', async () => {
    const lifecycle = new Mutex()
    await expect(
      lifecycle.run(async () => {
        throw new Error('rebuild failed')
      })
    ).rejects.toThrow('rebuild failed')
    await expect(lifecycle.run(async () => 'next')).resolves.toBe('next')
  })

  test('five concurrent auth-loss reports run one sign-out', async () => {
    const flight = new SingleFlight<void>()
    let signOuts = 0
    let logLines = 0
    const authLoss = (): Promise<void> =>
      flight.run(async () => {
        signOuts += 1
        logLines += 1
        await tick(20)
      })
    await Promise.all([authLoss(), authLoss(), authLoss(), authLoss(), authLoss()])
    expect(signOuts).toBe(1)
    expect(logLines).toBe(1)
    // After it settles, a genuinely new incident may run again.
    await authLoss()
    expect(signOuts).toBe(2)
  })

  test('probe classification: only an auth code proves the login dead', () => {
    expect(isAuthLossCode('AUTH_KEY_UNREGISTERED')).toBe(true)
    expect(isAuthLossCode('SESSION_REVOKED')).toBe(true)
    expect(
      probeResultOf(Object.assign(new Error('x'), { errorMessage: 'AUTH_KEY_UNREGISTERED' }))
    ).toBe('auth-dead')
    expect(probeResultOf(new Error('The operation was aborted due to timeout'))).toBe('network')
    expect(probeResultOf(new Error('ECONNRESET'))).toBe('network')
    expect(probeResultOf(new Error('Sign in to Telegram first.'))).toBe('network')
  })
})

test.describe('file-DC auth recovery @smoke', () => {
  const authError = (): Error =>
    Object.assign(new Error('AUTH_KEY_UNREGISTERED'), { errorMessage: 'AUTH_KEY_UNREGISTERED' })
  const isAuthError = (error: unknown): boolean =>
    isAuthLossCode((error as { errorMessage?: string })?.errorMessage ?? '')

  test('main alive: pool dropped once, chunk retried, session preserved', async () => {
    let drops = 0
    let signOuts = 0
    const bytes = await handleFileAuthError({
      probe: async () => 'alive',
      dropPool: async () => {
        drops += 1
      },
      retry: async () => Buffer.from('chunk'),
      onAuthDead: async () => {
        signOuts += 1
      },
      isAuthError
    })
    expect(bytes.toString()).toBe('chunk')
    expect(drops).toBe(1)
    expect(signOuts).toBe(0)
  })

  test('main auth-dead: one sign-out, no retry', async () => {
    let retries = 0
    let signOuts = 0
    await expect(
      handleFileAuthError({
        probe: async () => 'auth-dead',
        dropPool: async () => {},
        retry: async () => {
          retries += 1
          return Buffer.alloc(0)
        },
        onAuthDead: async () => {
          signOuts += 1
        },
        isAuthError
      })
    ).rejects.toBeInstanceOf(AuthDeadError)
    expect(retries).toBe(0)
    expect(signOuts).toBe(1)
  })

  test('probe network failure: session NOT cleared, chunk fails transient', async () => {
    let signOuts = 0
    let drops = 0
    await expect(
      handleFileAuthError({
        probe: async () => 'network',
        dropPool: async () => {
          drops += 1
        },
        retry: async () => Buffer.alloc(0),
        onAuthDead: async () => {
          signOuts += 1
        },
        isAuthError
      })
    ).rejects.toBeInstanceOf(AuthTransientError)
    expect(signOuts).toBe(0)
    expect(drops).toBe(0)
  })

  test('retry hits auth again but main still alive: transient, no sign-out', async () => {
    let probes = 0
    let signOuts = 0
    await expect(
      handleFileAuthError({
        probe: async () => {
          probes += 1
          return 'alive'
        },
        dropPool: async () => {},
        retry: async () => {
          throw authError()
        },
        onAuthDead: async () => {
          signOuts += 1
        },
        isAuthError
      })
    ).rejects.toBeInstanceOf(AuthTransientError)
    expect(probes).toBe(2)
    expect(signOuts).toBe(0)
  })
})

class FakeSender {
  disconnects = 0
  async disconnect(): Promise<void> {
    this.disconnects += 1
  }
}

test.describe('shared sender pool @smoke', () => {
  test('concurrent readers never overshoot the cap; extras share', async () => {
    const pool = new SenderPool<FakeSender>(() => 4)
    let created = 0
    const create = async (): Promise<{ sender: FakeSender; owned: boolean }> => {
      created += 1
      await tick(15)
      return { sender: new FakeSender(), owned: true }
    }
    const guard = new AbortController().signal
    const entries = await Promise.all(
      Array.from({ length: 8 }, () => pool.acquire(4, guard, create))
    )
    expect(created).toBe(4)
    expect(pool.size(4)).toBe(4)
    expect(new Set(entries.map((entry) => entry.sender)).size).toBe(4)
    for (const entry of entries) pool.release(entry)
    // Idle senders are reused by the next download, not rebuilt.
    const again = await pool.acquire(4, guard, create)
    expect(created).toBe(4)
    pool.release(again)
  })

  test('an aborted creation is disconnected when it settles, never pooled', async () => {
    const events: string[] = []
    const pool = new SenderPool<FakeSender>(
      () => 8,
      (event) => events.push(event.type)
    )
    const sender = new FakeSender()
    const abort = new AbortController()
    const acquiring = pool.acquire(4, abort.signal, async () => {
      await tick(30)
      return { sender, owned: true }
    })
    await tick(5)
    abort.abort(new Error('reader stopped'))
    await expect(acquiring).rejects.toThrow('reader stopped')
    await expect.poll(() => sender.disconnects).toBe(1)
    expect(pool.size(4)).toBe(0)
    expect(events).toContain('abandoned')
  })

  test('drop awaits disconnects and empties the pool; borrowed senders survive', async () => {
    const pool = new SenderPool<FakeSender>(() => 8)
    const owned = new FakeSender()
    const borrowed = new FakeSender()
    const guard = new AbortController().signal
    const a = await pool.acquire(4, guard, async () => ({ sender: owned, owned: true }))
    pool.release(a)
    // Force a second entry by holding the first busy.
    const held = await pool.acquire(4, guard, async () => ({ sender: owned, owned: true }))
    const b = await pool.acquire(4, guard, async () => ({ sender: borrowed, owned: false }))
    pool.release(b)
    pool.release(held)
    expect(pool.size(4)).toBe(2)
    await pool.drop(4)
    expect(pool.size(4)).toBe(0)
    expect(owned.disconnects).toBe(1)
    expect(borrowed.disconnects).toBe(0)
  })

  test('evicting a dead-key sender removes it so the next acquire rebuilds', async () => {
    const pool = new SenderPool<FakeSender>(() => 8)
    let created = 0
    const create = async (): Promise<{ sender: FakeSender; owned: boolean }> => {
      created += 1
      return { sender: new FakeSender(), owned: true }
    }
    const guard = new AbortController().signal
    const first = await pool.acquire(4, guard, create)
    pool.release(first, true)
    await expect.poll(() => pool.size(4)).toBe(0)
    const second = await pool.acquire(4, guard, create)
    expect(created).toBe(2)
    expect(second.sender).not.toBe(first.sender)
    pool.release(second)
  })

  test('pools are per-DC and the cap follows the reader count', async () => {
    let cap = 4
    const pool = new SenderPool<FakeSender>(() => cap)
    const guard = new AbortController().signal
    const create = async (): Promise<{ sender: FakeSender; owned: boolean }> => {
      await tick(5)
      return { sender: new FakeSender(), owned: true }
    }
    const dc4 = await Promise.all(Array.from({ length: 6 }, () => pool.acquire(4, guard, create)))
    const dc2 = await Promise.all(Array.from({ length: 6 }, () => pool.acquire(2, guard, create)))
    expect(pool.size(4)).toBe(4)
    expect(pool.size(2)).toBe(4)
    for (const entry of [...dc4, ...dc2]) pool.release(entry)
    cap = 8
    const more = await Promise.all(Array.from({ length: 8 }, () => pool.acquire(4, guard, create)))
    expect(pool.size(4)).toBe(8)
    for (const entry of more) pool.release(entry)
  })

  test('drop and evict never disconnect a sender another download is using', async () => {
    const pool = new SenderPool<FakeSender>(() => 8)
    const sender = new FakeSender()
    const guard = new AbortController().signal
    const create = async (): Promise<{ sender: FakeSender; owned: boolean }> => ({
      sender,
      owned: true
    })
    const first = await pool.acquire(4, guard, create)
    const second = await pool.acquire(4, guard, create)
    expect(second).toBe(first)
    // One download evicts; the other still holds the sender.
    pool.release(first, true)
    expect(sender.disconnects).toBe(0)
    // A drop while busy also waits for the last release.
    await pool.drop(4)
    expect(sender.disconnects).toBe(0)
    pool.release(second)
    await expect.poll(() => sender.disconnects).toBe(1)
    expect(pool.size(4)).toBe(0)
  })

  test('trim brings the pool down when the reader count shrinks', async () => {
    let cap = 8
    const pool = new SenderPool<FakeSender>(() => cap)
    const guard = new AbortController().signal
    const create = async (): Promise<{ sender: FakeSender; owned: boolean }> => {
      await tick(5)
      return { sender: new FakeSender(), owned: true }
    }
    const entries = await Promise.all(
      Array.from({ length: 8 }, () => pool.acquire(4, guard, create))
    )
    for (const entry of entries) pool.release(entry)
    expect(pool.size(4)).toBe(8)
    cap = 4
    pool.trim()
    await expect.poll(() => pool.size(4)).toBe(4)
  })

  test('a borrowed sender is pooled once, not copied per acquire', async () => {
    const pool = new SenderPool<FakeSender>(() => 8)
    const shared = new FakeSender()
    const guard = new AbortController().signal
    const create = async (): Promise<{ sender: FakeSender; owned: boolean }> => ({
      sender: shared,
      owned: false
    })
    const a = await pool.acquire(4, guard, create)
    const b = await pool.acquire(4, guard, create)
    expect(b).toBe(a)
    expect(pool.size(4)).toBe(1)
    pool.release(a)
    pool.release(b)
    await pool.drop(4)
    expect(shared.disconnects).toBe(0)
    expect(pool.size(4)).toBe(0)
  })

  test('concurrent drops await the same disconnects', async () => {
    const pool = new SenderPool<FakeSender>(() => 8)
    let releaseDisconnect: (() => void) | undefined
    const slow = new (class extends FakeSender {
      override async disconnect(): Promise<void> {
        await new Promise<void>((resolve) => {
          releaseDisconnect = resolve
        })
        this.disconnects += 1
      }
    })()
    const guard = new AbortController().signal
    const entry = await pool.acquire(4, guard, async () => ({ sender: slow, owned: true }))
    pool.release(entry)
    let secondDone = false
    const first = pool.drop(4)
    const second = pool.drop(4).then(() => {
      secondDone = true
    })
    await tick(20)
    expect(secondDone).toBe(false)
    releaseDisconnect?.()
    await Promise.all([first, second])
    expect(secondDone).toBe(true)
    expect(pool.size(4)).toBe(0)
  })
})

test.describe('an earlier build churn and unreachable state @smoke', () => {
  test('transient failures keep the sender; repeated ones retire it; success resets', async () => {
    const pool = new SenderPool<FakeSender>(() => 8, undefined, { maxTransientFailures: 3 })
    let created = 0
    const create = async (): Promise<{ sender: FakeSender; owned: boolean }> => {
      created += 1
      return { sender: new FakeSender(), owned: true }
    }
    const guard = new AbortController().signal
    // Two tunnel drops: same sender reacquired, nothing rebuilt.
    for (let i = 0; i < 2; i++) {
      const entry = await pool.acquire(4, guard, create)
      pool.release(entry, 'transient')
    }
    expect(created).toBe(1)
    expect(pool.size(4)).toBe(1)
    // A landed chunk resets the count.
    const ok = await pool.acquire(4, guard, create)
    pool.release(ok, 'ok')
    for (let i = 0; i < 2; i++) {
      const entry = await pool.acquire(4, guard, create)
      pool.release(entry, 'transient')
    }
    expect(pool.size(4)).toBe(1)
    // Third in a row retires it; the next acquire rebuilds exactly one.
    const last = await pool.acquire(4, guard, create)
    pool.release(last, 'transient')
    await expect.poll(() => pool.size(4)).toBe(0)
    const rebuilt = await pool.acquire(4, guard, create)
    expect(created).toBe(2)
    pool.release(rebuilt, 'ok')
  })

  test('creations are gated per DC, not stormed by every reader', async () => {
    const pool = new SenderPool<FakeSender>(() => 8, undefined, { maxConcurrentCreations: 2 })
    let inFlight = 0
    let peak = 0
    const create = async (): Promise<{ sender: FakeSender; owned: boolean }> => {
      inFlight += 1
      peak = Math.max(peak, inFlight)
      await tick(20)
      inFlight -= 1
      return { sender: new FakeSender(), owned: true }
    }
    const guard = new AbortController().signal
    const entries = await Promise.all(
      Array.from({ length: 8 }, () => pool.acquire(4, guard, create))
    )
    expect(peak).toBeLessThanOrEqual(2)
    expect(pool.size(4)).toBe(8)
    for (const entry of entries) pool.release(entry, 'ok')
  })

  test('a failed creation cools the DC down with doubling backoff', async () => {
    let now = 0
    const sleeps: number[] = []
    const pool = new SenderPool<FakeSender>(() => 8, undefined, {
      createBackoffBaseMs: 1_000,
      createBackoffMaxMs: 15_000,
      now: () => now,
      sleep: async (ms) => {
        sleeps.push(ms)
        now += ms
      }
    })
    const guard = new AbortController().signal
    let attempts = 0
    const failing = async (): Promise<{ sender: FakeSender; owned: boolean }> => {
      attempts += 1
      throw new Error('tunnel down')
    }
    await expect(pool.acquire(4, guard, failing)).rejects.toThrow('tunnel down')
    // Next creation waits the first cooldown before even trying.
    await expect(pool.acquire(4, guard, failing)).rejects.toThrow('tunnel down')
    expect(sleeps).toEqual([1_000])
    // And the doubled one after that.
    await expect(pool.acquire(4, guard, failing)).rejects.toThrow('tunnel down')
    expect(sleeps).toEqual([1_000, 2_000])
    expect(attempts).toBe(3)
    // The next creation waits the 4s cooldown, then succeeds and clears it.
    const entry = await pool.acquire(4, guard, async () => ({
      sender: new FakeSender(),
      owned: true
    }))
    pool.release(entry, 'ok')
    const again = await pool.acquire(4, guard, async () => ({
      sender: new FakeSender(),
      owned: true
    }))
    expect(sleeps).toEqual([1_000, 2_000, 4_000])
    pool.release(again, 'ok')
  })

  test('restore retry backoff doubles and caps; only auth codes sign out', () => {
    expect(restoreRetryDelayMs(0)).toBe(15_000)
    expect(restoreRetryDelayMs(1)).toBe(30_000)
    expect(restoreRetryDelayMs(2)).toBe(60_000)
    expect(restoreRetryDelayMs(3)).toBe(120_000)
    expect(restoreRetryDelayMs(10)).toBe(120_000)
    // The classification restore() uses: network failures are 'unreachable',
    // never a sign-in prompt.
    expect(probeResultOf(new Error('Proxy socks5://127.0.0.1:10809 unreachable'))).toBe('network')
    expect(probeResultOf(new Error('The operation was aborted due to timeout'))).toBe('network')
    expect(probeResultOf(Object.assign(new Error('x'), { errorMessage: 'SESSION_REVOKED' }))).toBe(
      'auth-dead'
    )
  })
})
