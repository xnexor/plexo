/**
 * The small concurrency primitives the Telegram service's lifecycle is built on.
 * Kept free of Electron and GramJS so the e2e suite can drive them with fakes:
 * the 2026-12-21 sign-outs came from exactly these shapes being absent — several
 * readers rebuilding the client, and clearing the session, at the same time.
 */

/** Runs tasks one at a time, in arrival order. A task that throws does not
 * poison the queue: the next task still runs. */
export class Mutex {
  private tail: Promise<void> = Promise.resolve()

  run<T>(task: () => Promise<T>): Promise<T> {
    const result = this.tail.then(task, task)
    this.tail = result.then(
      () => undefined,
      () => undefined
    )
    return result
  }
}

/** Shares one in-flight run between concurrent callers: while a run is going,
 * every caller gets its promise; the next call after it settles starts fresh. */
export class SingleFlight<T> {
  private inFlight: Promise<T> | undefined

  run(task: () => Promise<T>): Promise<T> {
    this.inFlight ??= task().finally(() => {
      this.inFlight = undefined
    })
    return this.inFlight
  }
}

/** What probing the main connection after a file-DC auth error proved. Only
 * 'auth-dead' may clear the stored session: 'network' means the probe itself
 * could not reach Telegram, which says nothing about the login. */
export type MainProbeResult = 'alive' | 'auth-dead' | 'network'

/** The failures that mean Telegram rejected the login itself — a revoked,
 * expired or killed session. Anything else is treated as transient. */
export function isAuthLossCode(code: string): boolean {
  return /AUTH_KEY_UNREGISTERED|AUTH_KEY_DUPLICATED|SESSION_REVOKED|USER_DEACTIVATED|SESSION_EXPIRED|AUTH_KEY_PERM_EMPTY/.test(
    code
  )
}

/** Classifies a main-probe failure: an auth code is a dead login, everything
 * else (timeout, dropped socket, proxy down) is a network failure. */
export function probeResultOf(error: unknown): MainProbeResult {
  const code =
    (error as { errorMessage?: string; message?: string } | null)?.errorMessage ??
    (error instanceof Error ? error.message : String(error))
  return isAuthLossCode(code) ? 'auth-dead' : 'network'
}

/** Thrown by handleFileAuthError when the login is proven dead and the caller
 * should report a sign-out. */
export class AuthDeadError extends Error {}

/** Thrown by handleFileAuthError when the session must be kept but this chunk
 * cannot be fetched right now — the transfer retries it as a network failure. */
export class AuthTransientError extends Error {}

/**
 * A file-DC auth error is not proof the login died: the file senders hold
 * their own per-DC keys, and Telegram can kill those while the main session
 * lives (2026-12-21: five AUTH_KEY_UNREGISTERED on DC4, main on DC1, and the
 * app cleared a possibly-live session without checking). So: probe the main
 * connection first. Alive — drop the file-DC pool once and retry the chunk.
 * Auth-dead — hand over to onAuthDead (the one sign-out path). Network — keep
 * the session and fail this chunk as transient. A retry that hits another
 * file-DC auth error probes once more; if the main session still lives, the
 * chunk fails transient rather than signing the user out.
 */
export async function handleFileAuthError<T>(deps: {
  probe: () => Promise<MainProbeResult>
  dropPool: () => Promise<void>
  retry: () => Promise<T>
  onAuthDead: () => Promise<void>
  isAuthError: (error: unknown) => boolean
}): Promise<T> {
  const first = await deps.probe()
  if (first === 'auth-dead') {
    await deps.onAuthDead()
    throw new AuthDeadError('main session auth-dead')
  }
  if (first === 'network') {
    throw new AuthTransientError('main probe unreachable')
  }
  await deps.dropPool()
  try {
    return await deps.retry()
  } catch (error) {
    if (!deps.isAuthError(error)) throw error
    const second = await deps.probe()
    if (second === 'auth-dead') {
      await deps.onAuthDead()
      throw new AuthDeadError('main session auth-dead after pool rebuild')
    }
    throw new AuthTransientError('file DC auth rejected again; main session preserved')
  }
}

/** How long before a stored session that could not be restored for network
 * reasons is tried again: doubling from 15 s, capped at two minutes. A
 * tunnel that comes back restores the session by itself; one that stays
 * down is asked ever less often, never hammered — and the dialog shows
 * 'unreachable', not a sign-in prompt, the whole time. */
export function restoreRetryDelayMs(attempt: number): number {
  return Math.min(15_000 * 2 ** Math.max(0, attempt), 120_000)
}
