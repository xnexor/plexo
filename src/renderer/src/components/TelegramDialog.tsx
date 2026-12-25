import { enabledNetworkIds } from '@shared/networkPreferences'
import {
  newTelegramMediaItems,
  partitionTelegramMediaItems,
  TelegramMediaClassifier
} from '@shared/telegramDedup'
import { needsEnabledNetwork } from '@shared/proxy'
import type {
  TelegramAuthState,
  TelegramDownloadedEntry,
  TelegramMediaItem,
  TelegramMediaType
} from '@shared/types'
import { cn } from 'cn'
import {
  Clapperboard,
  File,
  Film,
  FolderOpen,
  Image as ImageIcon,
  Music,
  RotateCw,
  Send,
  Smile,
  X
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useAppStore } from '../store/useAppStore'
import { describeError, formatBytes, formatWhen } from '../utils/format'
import { Button } from './ui/button'
import { Checkbox } from './ui/checkbox'
import { Dialog, DialogContent, DialogTitle } from './ui/dialog'
import { Input } from './ui/input'
import { Tooltip, TooltipContent, TooltipTrigger } from './ui/tooltip'

/** Telegram, as FinchFetch reaches it: the user's own session, and only Saved Messages — the "me"
 * peer every request here is hard-pinned to. Signed in, it lists the media there; a pick of it
 * starts downloads the manager runs like any other. */

export function TelegramDialog(): React.JSX.Element {
  const open = useAppStore((store) => store.telegramOpen)
  const close = useAppStore((store) => store.closeTelegram)

  return (
    <Dialog open={open} disablePointerDismissal onOpenChange={(next) => !next && close()}>
      <DialogContent
        showCloseButton={false}
        className="flex max-h-[calc(100%-2rem)] flex-col gap-0 p-0 sm:max-w-[560px]"
      >
        {open && <TelegramPanel onDone={close} />}
      </DialogContent>
    </Dialog>
  )
}

function TelegramPanel({ onDone }: { onDone: () => void }): React.JSX.Element {
  const [auth, setAuth] = useState<TelegramAuthState | null>(null)

  useEffect(() => {
    let stale = false
    void window.finchFetch.telegramState().then((state) => {
      if (!stale) setAuth(state)
    })
    const unsubscribe = window.finchFetch.onTelegramAuth((state) => setAuth(state))
    return () => {
      stale = true
      unsubscribe()
    }
  }, [])

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="border-b-[0.5px] border-border px-5 py-4">
        <div className="flex items-center justify-between gap-3">
          <DialogTitle>Telegram — Saved Messages</DialogTitle>
          <div className="flex items-center gap-1">
            {(auth?.signedIn || auth?.sessionState) && <SignOut />}
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="Close"
              onClick={onDone}
            >
              <X aria-hidden />
            </Button>
          </div>
        </div>
        <p className="mt-1.5 text-[12px] leading-[1.5] text-[var(--text-secondary)]">
          FinchFetch is an unofficial Telegram client: signing in grants it full access to your
          account, though it reads nothing but Saved Messages.
        </p>
      </div>
      {auth === null ? (
        <div className="px-5 py-8 text-center text-[12.5px] text-muted-foreground">
          Checking Telegram…
        </div>
      ) : auth.signedIn ? (
        <SavedMessagesBrowser onDone={onDone} />
      ) : auth.sessionState ? (
        <TelegramUnreachable auth={auth} />
      ) : (
        <TelegramLogin auth={auth} />
      )}
    </div>
  )
}

/** A stored session Telegram has not rejected, but the route to it is down
 * (an earlier build): say that plainly and offer a retry — never the QR/sign-in,
 * which reads as 'signed out' and invites a needless re-login. Restore also
 * retries by itself with backoff in main. */
function TelegramUnreachable({ auth }: { auth: TelegramAuthState }): React.JSX.Element {
  const [busy, setBusy] = useState(false)
  const restoring = auth.sessionState === 'restoring'
  return (
    <div className="flex flex-col items-center gap-3 px-5 py-8">
      <p className="text-center text-[12.5px] leading-[1.5]">
        {restoring
          ? 'Reconnecting to Telegram with your saved session…'
          : 'Your Telegram session is saved, but Telegram is unreachable right now — check the proxy/tunnel. You are not signed out, and no new sign-in is needed.'}
      </p>
      {auth.error && !restoring && (
        <p
          role="alert"
          className="text-center text-[12px] leading-[1.4] text-[var(--color-danger)]"
        >
          {auth.error}
        </p>
      )}
      <Button
        type="button"
        variant="outline"
        size="xs"
        disabled={busy || restoring}
        onClick={() => {
          setBusy(true)
          void window.finchFetch
            .telegramRestore()
            .catch(() => {})
            .finally(() => setBusy(false))
        }}
      >
        {busy || restoring ? 'Reconnecting…' : 'Retry'}
      </Button>
    </div>
  )
}

function SignOut(): React.JSX.Element {
  const [busy, setBusy] = useState(false)
  return (
    <Button
      type="button"
      variant="ghost"
      size="xs"
      disabled={busy}
      onClick={() => {
        setBusy(true)
        void window.finchFetch.telegramLogout().catch(() => setBusy(false))
      }}
    >
      Sign out
    </Button>
  )
}

const fieldLabelClass = 'w-24 shrink-0 text-[12.5px] text-[var(--text-secondary)]'
const errorClass = 'text-[12px] leading-[1.4] text-[var(--color-danger)]'

/** The sign-in steps, driven by what main reports: a QR to scan (default, when the user's
 * own credentials from an earlier sign-in exist), then the code or the
 * two-step-verification password if those flows are used. */
function TelegramLogin({ auth }: { auth: TelegramAuthState }): React.JSX.Element {
  const canQr = auth.hasOwnKeys === true
  const [mode, setMode] = useState<'qr' | 'form'>(canQr ? 'qr' : 'form')
  const [apiId, setApiId] = useState(auth.apiId ? String(auth.apiId) : '')
  const [apiHash, setApiHash] = useState('')
  const [phone, setPhone] = useState(auth.phone ?? '')
  const [code, setCode] = useState('')
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  // The api_hash never comes prefilled (main never sends it), and stored own keys keep
  // winning while the fields stay empty (see main's startLogin).
  const [showApi, setShowApi] = useState(auth.hasOwnKeys !== true)

  const run = (work: () => Promise<void>): void => {
    setBusy(true)
    void work().finally(() => setBusy(false))
  }

  const startQr = useCallback((): void => {
    // Failures arrive as state pushes from main; the dialog just shows them.
    void window.finchFetch.telegramStartQrLogin().catch(() => {})
  }, [])

  useEffect(() => {
    if (mode === 'qr') startQr()
  }, [mode, startQr])

  if (auth.awaitingPassword) {
    return (
      <form
        className="flex flex-col gap-3 px-5 py-4"
        onSubmit={(event) => {
          event.preventDefault()
          run(() => window.finchFetch.telegramSubmitPassword(password))
        }}
      >
        <p className="text-[12.5px] leading-[1.5]">
          Your account has two-step verification. Enter its password.
        </p>
        <div className="flex items-center gap-3">
          <label htmlFor="tg-password" className={fieldLabelClass}>
            Password
          </label>
          <Input
            id="tg-password"
            type="password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            autoFocus
          />
        </div>
        {auth.error && (
          <p role="alert" className={errorClass}>
            {auth.error}
          </p>
        )}
        <Button type="submit" disabled={busy || password.length === 0}>
          {busy ? 'Signing in…' : 'Sign in'}
        </Button>
      </form>
    )
  }

  if (auth.awaitingCode) {
    return (
      <form
        className="flex flex-col gap-3 px-5 py-4"
        onSubmit={(event) => {
          event.preventDefault()
          run(() => window.finchFetch.telegramSubmitCode(code))
        }}
      >
        <p className="text-[12.5px] leading-[1.5]">
          Telegram sent a code to <span className="font-medium">{auth.phone}</span>. Enter it here.
        </p>
        <div className="flex items-center gap-3">
          <label htmlFor="tg-code" className={fieldLabelClass}>
            Code
          </label>
          <Input
            id="tg-code"
            value={code}
            onChange={(event) => setCode(event.target.value)}
            inputMode="numeric"
            autoFocus
          />
        </div>
        {auth.error && (
          <p role="alert" className={errorClass}>
            {auth.error}
          </p>
        )}
        <Button type="submit" disabled={busy || code.trim().length === 0}>
          {busy ? 'Checking…' : 'Continue'}
        </Button>
      </form>
    )
  }

  if (mode === 'qr') {
    return (
      <div className="flex flex-col items-center gap-3 px-5 py-4">
        {auth.qrDataUrl ? (
          <img
            src={auth.qrDataUrl}
            alt="Telegram login QR code"
            className="size-[232px] rounded-lg border-[0.5px] border-border bg-white p-1"
          />
        ) : (
          <div
            aria-live="polite"
            className="flex size-[232px] items-center justify-center rounded-lg border-[0.5px] border-border font-mono text-[11.5px] text-muted-foreground"
          >
            {auth.error ? '—' : 'Preparing QR…'}
          </div>
        )}
        <p className="text-center text-[12.5px] leading-[1.5]">
          Open Telegram on your phone →{' '}
          <span className="font-medium">Settings → Devices → Link Desktop Device</span>, and scan
          this. The code refreshes itself until scanned.
        </p>
        {auth.error && (
          <>
            <p role="alert" className={cn('text-center', errorClass)}>
              {auth.error}
            </p>
            <Button type="button" variant="outline" size="xs" onClick={startQr}>
              Retry
            </Button>
          </>
        )}
        {!auth.error && (
          <p aria-live="polite" className="font-mono text-[11px] text-muted-foreground">
            Waiting for scan…
          </p>
        )}
        <Button type="button" variant="ghost" size="xs" onClick={() => setMode('form')}>
          Sign in with a phone number instead
        </Button>
      </div>
    )
  }

  const needsApiFields = showApi
  return (
    <form
      className="flex flex-col gap-3 px-5 py-4"
      onSubmit={(event) => {
        event.preventDefault()
        run(() =>
          window.finchFetch.telegramStartLogin({
            apiId: Number(apiId),
            apiHash,
            phone
          })
        )
      }}
    >
      {needsApiFields ? (
        <p className="text-[12.5px] leading-[1.5]">
          FinchFetch needs an <span className="font-medium">api_id</span> and{' '}
          <span className="font-medium">api_hash</span> of your own: create an app at
          my.telegram.org → API development tools, and enter them here with your phone number.
        </p>
      ) : (
        <p className="text-[12.5px] leading-[1.5]">
          Enter your phone number and Telegram will send a login code.
        </p>
      )}
      {needsApiFields && (
        <>
          <div className="flex items-center gap-3">
            <label htmlFor="tg-api-id" className={fieldLabelClass}>
              api_id
            </label>
            <Input
              id="tg-api-id"
              value={apiId}
              onChange={(event) => setApiId(event.target.value)}
              inputMode="numeric"
              autoFocus
            />
          </div>
          <div className="flex items-center gap-3">
            <label htmlFor="tg-api-hash" className={fieldLabelClass}>
              api_hash
            </label>
            <Input
              id="tg-api-hash"
              value={apiHash}
              onChange={(event) => setApiHash(event.target.value)}
              placeholder={auth.hasOwnKeys ? 'stored — leave empty to keep it' : undefined}
            />
          </div>
        </>
      )}
      <div className="flex items-center gap-3">
        <label htmlFor="tg-phone" className={fieldLabelClass}>
          Phone
        </label>
        <Input
          id="tg-phone"
          value={phone}
          onChange={(event) => setPhone(event.target.value)}
          placeholder="+1 555 010 1234"
          inputMode="tel"
          autoFocus={!needsApiFields}
        />
      </div>
      {auth.hasOwnKeys === true && (
        <Button
          type="button"
          variant="ghost"
          size="xs"
          onClick={() => setShowApi((shown) => !shown)}
        >
          {showApi ? 'Use your stored api keys' : 'Enter different api keys'}
        </Button>
      )}
      {auth.error && (
        <p role="alert" className={errorClass}>
          {auth.error}
        </p>
      )}
      <Button type="submit" disabled={busy || !phone || (needsApiFields && (!apiId || !apiHash))}>
        {busy ? 'Sending code…' : 'Send code'}
      </Button>
      {canQr && (
        <Button type="button" variant="ghost" size="xs" onClick={() => setMode('qr')}>
          Use the QR code instead
        </Button>
      )}
    </form>
  )
}

const TYPE_ICON: Record<TelegramMediaType, React.ReactNode> = {
  photo: <ImageIcon aria-hidden className="size-4" />,
  video: <Film aria-hidden className="size-4" />,
  audio: <Music aria-hidden className="size-4" />,
  voice: <Music aria-hidden className="size-4" />,
  document: <File aria-hidden className="size-4" />,
  animation: <Clapperboard aria-hidden className="size-4" />,
  sticker: <Smile aria-hidden className="size-4" />
}

function itemSize(item: TelegramMediaItem): string {
  if (item.totalBytes > 0) return formatBytes(item.totalBytes)
  if (item.width && item.height) return `${item.width}×${item.height}`
  return 'Photo'
}

/** Rows rendered at once. The scan itself always covers all of Saved Messages;
 * this only keeps a backlog of thousands from locking the dialog while it
 * paints. Download all queues every new item, rendered or not. */
const ROWS_PER_RENDER = 250

interface ScanProgress {
  pages: number
  checked: number
  newFound: number
  complete: boolean
  cancelled: boolean
}

interface QueueProgress {
  done: number
  total: number
  skipped: number
  failed: number
  cancelled: boolean
}

/**
 * Saved Messages' downloadable media. Opening the dialog scans the whole of
 * Saved Messages — every page, not a 50-item batch — and lists every file the
 * permanent ledger does not already know. Scanning starts no download.
 * "Download all" queues every new file; the manager still runs one download
 * at a time and refuses duplicates again at start, so a stale list can never
 * queue a second copy. Downloaded media stays hidden even after its file or
 * folder is deleted or moved — the ledger remembers it — and comes back only
 * under the explicit "Show downloaded" choice, where ticking a row is the
 * user's deliberate re-download.
 */
function SavedMessagesBrowser({ onDone }: { onDone: () => void }): React.JSX.Element {
  const history = useAppStore((store) => store.history)
  const downloads = useAppStore((store) => store.downloads)
  const destinationDir = useAppStore((store) => store.destinationDir)
  const setDestinationDir = useAppStore((store) => store.setDestinationDir)
  const interfaces = useAppStore((store) => store.interfaces)
  const networkPreferences = useAppStore((store) => store.networkPreferences)
  const proxy = useAppStore((store) => store.proxy)
  const loadInterfaces = useAppStore((store) => store.loadInterfaces)

  const [items, setItems] = useState<TelegramMediaItem[]>([])
  const [downloaded, setDownloaded] = useState<TelegramDownloadedEntry[]>([])
  const [scan, setScan] = useState<ScanProgress>({
    pages: 0,
    checked: 0,
    newFound: 0,
    complete: false,
    cancelled: false
  })
  const [scanning, setScanning] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [selected, setSelected] = useState<Set<number>>(new Set())
  const [showDownloaded, setShowDownloaded] = useState(false)
  const [queue, setQueue] = useState<QueueProgress | null>(null)
  const [renderLimit, setRenderLimit] = useState(ROWS_PER_RENDER)
  const scanGeneration = useRef(0)
  const queueGeneration = useRef(0)
  const startedRef = useRef(false)
  // Read on a clock, not in render (impure), like the downloads list's "when"s.
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const interval = setInterval(() => setNow(Date.now()), 30_000)
    return () => clearInterval(interval)
  }, [])
  // Closing the dialog stops a scan or a queueing run where it stands;
  // downloads already queued keep going in the manager.
  useEffect(
    () => () => {
      scanGeneration.current += 1
      queueGeneration.current += 1
    },
    []
  )

  // Only a Telegram download's identity matters here, not its progress: keying
  // on identity keeps a running download's byte updates from re-classifying
  // the whole list several times a second.
  const telegramDownloadKey = Object.values(downloads)
    .filter((download) => download.kind === 'telegram')
    .map(
      (download) =>
        `${download.id}\0${download.url}\0${download.fileId ?? ''}\0${download.fileName}\0${download.totalBytes}`
    )
    .join('\n')
  const entries = useMemo(
    () => [
      ...history,
      ...Object.values(useAppStore.getState().downloads).filter(
        (download) => download.kind === 'telegram'
      ),
      ...downloaded
    ],
    // telegramDownloadKey stands in for the downloads object (see above).
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [history, downloaded, telegramDownloadKey]
  )
  const { newItems, downloadedIds } = useMemo(
    () => partitionTelegramMediaItems(items, entries),
    [items, entries]
  )
  // Shown downloaded rows are still de-duplicated within the list itself; only the
  // already-downloaded ones come back, marked, for an explicit re-download.
  const visibleItems = useMemo(
    () => (showDownloaded ? newTelegramMediaItems(items, []) : newItems),
    [showDownloaded, items, newItems]
  )
  const renderedItems = visibleItems.slice(0, renderLimit)

  /**
   * Scans all of Saved Messages, page by page, classifying each page against
   * the ledger as it arrives so progress is real and the work stays linear.
   * The list is published as pages land (throttled to every few pages on a
   * huge backlog) and always at the end. Stops at the end of Saved Messages,
   * a cursor that stops advancing, an error, or the user's Stop — a partial
   * scan is labelled as such and Download all stays off until a scan
   * completes, so "all" never quietly means "the part we reached".
   */
  const loadAll = useCallback(async (destination: string): Promise<void> => {
    const generation = ++scanGeneration.current
    const current = (): boolean => scanGeneration.current === generation
    setScanning(true)
    setError(null)
    setRenderLimit(ROWS_PER_RENDER)
    setScan({ pages: 0, checked: 0, newFound: 0, complete: false, cancelled: false })
    // Seed the permanent ledger from history and the destination folder before
    // listing, so files downloaded before the ledger existed, fallen out of capped
    // history, or deleted/moved since are hidden instead of offered as new again.
    // Seeding only adds records. A seeding failure only leaves the old view; the
    // manager still refuses duplicates at start.
    let seeded: TelegramDownloadedEntry[] = []
    try {
      seeded = await window.finchFetch.telegramDownloadedEntries(destination)
      if (!current()) return
      setDownloaded(seeded)
    } catch (cause) {
      if (current()) setError(describeError(cause))
    }
    const state = useAppStore.getState()
    const classifier = new TelegramMediaClassifier([
      ...state.history,
      ...Object.values(state.downloads),
      ...seeded
    ])
    const collected: TelegramMediaItem[] = []
    let cursor: number | undefined
    let pages = 0
    try {
      for (;;) {
        const page = await window.finchFetch.telegramListMedia(cursor, 100)
        if (!current()) return
        pages += 1
        collected.push(...page.items)
        classifier.add(page.items)
        const cursorStuck =
          page.nextOffsetId !== undefined && cursor !== undefined && page.nextOffsetId >= cursor
        const complete = page.exhausted || page.nextOffsetId === undefined || cursorStuck
        setScan({
          pages,
          checked: collected.length,
          newFound: classifier.newItems.length,
          complete,
          cancelled: false
        })
        if (complete || pages % 5 === 0) setItems([...collected])
        if (complete) break
        cursor = page.nextOffsetId
      }
    } catch (cause) {
      if (!current()) return
      setItems([...collected])
      setError(describeError(cause))
    } finally {
      if (current()) setScanning(false)
    }
  }, [])

  useEffect(() => {
    if (startedRef.current) return
    startedRef.current = true
    void loadAll(destinationDir)
    if (interfaces.length === 0) void loadInterfaces()
    // destinationDir is the folder at first open; later changes re-scan explicitly.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loadAll, interfaces.length, loadInterfaces])

  const stopScan = (): void => {
    scanGeneration.current += 1
    setScanning(false)
    setScan((previous) => ({ ...previous, cancelled: true }))
  }

  const chooseDestination = async (): Promise<void> => {
    const dir = await window.finchFetch.chooseDestinationFolder(destinationDir).catch(() => null)
    if (dir) {
      setDestinationDir(dir)
      // The new folder's files are already-downloaded too: re-seed and re-scan.
      void loadAll(dir)
    }
  }

  /**
   * Queues picks one by one, reporting progress, so a backlog of thousands
   * never fires thousands of starts at once and Stop queueing means exactly
   * that. A pick the manager refuses as a duplicate is counted as skipped,
   * not an error that stops the rest. Downloads already queued are the
   * manager's; it runs one at a time.
   */
  const queueDownloads = async (picks: TelegramMediaItem[]): Promise<void> => {
    if (picks.length === 0 || queue) return
    // Honour the saved network selection (Settings and New download share it).
    // With the proxy route on no network needs to be on — the manager
    // attributes the download to a present network as its label/limits carrier.
    // Direct (proxy off), all off still means none start.
    const interfaceIds = enabledNetworkIds(
      networkPreferences,
      interfaces.map((iface) => iface.id)
    )
    if (interfaceIds.length === 0 && needsEnabledNetwork('telegram', proxy)) {
      setError('All networks are off — turn one on in Settings to download.')
      return
    }
    const generation = ++queueGeneration.current
    const progress: QueueProgress = {
      done: 0,
      total: picks.length,
      skipped: 0,
      failed: 0,
      cancelled: false
    }
    setQueue({ ...progress })
    setError(null)
    let lastError: string | null = null
    for (const item of picks) {
      if (queueGeneration.current !== generation) {
        progress.cancelled = true
        break
      }
      try {
        await window.finchFetch.startDownload({
          kind: 'telegram',
          messageId: item.messageId,
          fileId: item.fileId,
          mediaType: item.type,
          url: `telegram://saved-messages/${item.messageId}`,
          destinationDir,
          suggestedFileName: item.fileName,
          totalBytes: item.totalBytes,
          supportsRanges: true,
          interfaceIds,
          etag: null,
          lastModified: null,
          // Ticking a row shown under "Show downloaded" is the explicit choice to
          // download it again; new rows never carry this.
          ...(downloadedIds.has(item.messageId) && { allowRedownload: true })
        })
      } catch (cause) {
        const message = describeError(cause)
        if (/^Already downloaded|^Already downloading/.test(message)) progress.skipped += 1
        else {
          progress.failed += 1
          lastError = message
        }
      }
      progress.done += 1
      if (queueGeneration.current === generation) setQueue({ ...progress })
    }
    if (queueGeneration.current !== generation) return
    if (lastError && progress.failed > 0) {
      setError(
        `${progress.failed} of ${progress.total} could not be queued. Last error: ${lastError}`
      )
    }
    // Everything queued: close onto the downloads list. A stopped or partly
    // failed run stays open so its summary is read, not guessed at.
    if (!progress.cancelled && progress.failed === 0) onDone()
  }

  const stopQueueing = (): void => {
    queueGeneration.current += 1
    setQueue((previous) => (previous ? { ...previous, cancelled: true } : previous))
  }

  const toggle = (messageId: number, on: boolean): void =>
    setSelected((previous) => {
      const next = new Set(previous)
      if (on) next.add(messageId)
      else next.delete(messageId)
      return next
    })

  const picked = visibleItems.filter((item) => selected.has(item.messageId))
  const pickedBytes = picked.reduce((sum, item) => sum + item.totalBytes, 0)
  const newBytes = newItems.reduce((sum, item) => sum + item.totalBytes, 0)
  const noNetworks =
    needsEnabledNetwork('telegram', proxy) &&
    interfaces.length > 0 &&
    enabledNetworkIds(
      networkPreferences,
      interfaces.map((iface) => iface.id)
    ).length === 0
  const pickedNew = picked.filter((item) => !downloadedIds.has(item.messageId))
  const allSelected = newItems.length > 0 && pickedNew.length === newItems.length
  const toggleAll = (on: boolean): void =>
    setSelected((previous) => {
      const next = new Set(previous)
      // Select all means every new item; an already-downloaded row is ticked only
      // one by one, deliberately.
      for (const item of newItems) {
        if (on) next.add(item.messageId)
        else next.delete(item.messageId)
      }
      return next
    })
  const queueing = queue !== null && !queue.cancelled && queue.done < queue.total

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center justify-between px-5 pt-2">
        <span className="flex items-center gap-3">
          {newItems.length > 0 && (
            <label className="flex items-center gap-2 text-[12px] font-medium">
              <Checkbox
                checked={allSelected}
                indeterminate={pickedNew.length > 0 && !allSelected}
                onCheckedChange={(checked) => toggleAll(checked)}
              />
              Select all
            </label>
          )}
          <span className="font-mono text-[11px] leading-none text-muted-foreground">
            {newItems.length > 0 &&
              `${newItems.length} new ${newItems.length === 1 ? 'item' : 'items'}`}
          </span>
          <label className="flex items-center gap-2 text-[12px] font-medium">
            <Checkbox
              checked={showDownloaded}
              onCheckedChange={(checked) => {
                setShowDownloaded(checked)
                setRenderLimit(ROWS_PER_RENDER)
              }}
            />
            Show downloaded
          </label>
        </span>
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label="Refresh"
                disabled={scanning || queueing}
                onClick={() => void loadAll(destinationDir)}
              >
                <RotateCw aria-hidden />
              </Button>
            }
          />
          <TooltipContent>Refresh — scan all of Saved Messages again</TooltipContent>
        </Tooltip>
      </div>
      {(scanning || scan.cancelled || (!scan.complete && scan.checked > 0)) && (
        <div className="flex items-center gap-3 px-5 pt-2" aria-live="polite">
          <span className="font-mono text-[11px] text-muted-foreground">
            {scanning
              ? `Scanning Saved Messages… ${scan.checked} checked · ${scan.newFound} new`
              : scan.cancelled
                ? `Scan stopped — ${scan.checked} checked · ${scan.newFound} new so far. Refresh to scan everything.`
                : `Scan incomplete — ${scan.checked} checked · ${scan.newFound} new so far.`}
          </span>
          {scanning && (
            <Button type="button" variant="outline" size="xs" onClick={stopScan}>
              Stop scanning
            </Button>
          )}
        </div>
      )}
      {queue && (
        <div className="flex items-center gap-3 px-5 pt-2" aria-live="polite">
          <span className="font-mono text-[11px] text-muted-foreground">
            {queueing
              ? `Queueing ${queue.done} of ${queue.total}…`
              : queue.cancelled
                ? `Queueing stopped at ${queue.done} of ${queue.total}. Queued downloads keep going one at a time.`
                : `Queued ${queue.done - queue.skipped - queue.failed} of ${queue.total}` +
                  (queue.skipped > 0 ? ` · ${queue.skipped} already downloaded, skipped` : '') +
                  (queue.failed > 0 ? ` · ${queue.failed} failed` : '')}
          </span>
          {queueing && (
            <Button type="button" variant="outline" size="xs" onClick={stopQueueing}>
              Stop queueing
            </Button>
          )}
        </div>
      )}
      <div className="min-h-0 flex-1 overflow-y-auto px-5 py-3">
        {visibleItems.length === 0 && !scanning && !error ? (
          <p className="py-8 text-center text-[12.5px] text-muted-foreground">
            No new media in Saved Messages — everything here is already downloaded.
          </p>
        ) : (
          <div role="group" aria-label="Saved Messages media">
            {renderedItems.map((item) => (
              <label
                key={item.messageId}
                className="flex items-center gap-3 rounded-lg px-1 py-1.5"
              >
                <Checkbox
                  checked={selected.has(item.messageId)}
                  onCheckedChange={(checked) => toggle(item.messageId, checked)}
                />
                {item.thumbnail ? (
                  <img
                    src={item.thumbnail}
                    alt=""
                    className="size-9 shrink-0 rounded-md border-[0.5px] border-border object-cover"
                  />
                ) : (
                  <span className="flex size-9 shrink-0 items-center justify-center rounded-md border-[0.5px] border-border bg-secondary text-muted-foreground">
                    {TYPE_ICON[item.type]}
                  </span>
                )}
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[12.5px] font-medium">{item.fileName}</span>
                  <span className="block font-mono text-[11px] text-[var(--text-secondary)]">
                    {item.type} · {itemSize(item)} · {formatWhen(item.date * 1000, now)}
                    {downloadedIds.has(item.messageId) &&
                      ' · already downloaded — tick to download again'}
                  </span>
                </span>
              </label>
            ))}
            {visibleItems.length > renderedItems.length && (
              <div className="flex items-center justify-center gap-3 py-3">
                <span className="font-mono text-[11px] text-muted-foreground">
                  Showing {renderedItems.length} of {visibleItems.length}
                </span>
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  onClick={() => setRenderLimit((limit) => limit + ROWS_PER_RENDER)}
                >
                  Show more
                </Button>
              </div>
            )}
          </div>
        )}
        {scanning && visibleItems.length === 0 && (
          <p className="py-3 text-center font-mono text-[11px] text-muted-foreground">Scanning…</p>
        )}
        {error && (
          <p role="alert" className={cn('py-2 text-center', errorClass)}>
            {error}
          </p>
        )}
      </div>
      <div className="flex items-center gap-2 border-t-[0.5px] border-border px-5 py-3">
        <Button
          type="button"
          variant="ghost"
          size="xs"
          disabled={queueing}
          onClick={() => void chooseDestination()}
        >
          <FolderOpen data-icon="inline-start" />
          {destinationDir.split(/[\\/]/).pop() || destinationDir}
        </Button>
        {noNetworks && (
          <span role="alert" className="text-[12px] text-[var(--color-danger)]">
            All networks are off — turn one on in Settings.
          </span>
        )}
        <div className="flex-1" />
        <Button
          type="button"
          variant="outline"
          disabled={queueing || scanning || !scan.complete || newItems.length === 0 || noNetworks}
          onClick={() => void queueDownloads(newItems)}
        >
          <Send data-icon="inline-start" />
          {`Download all ${newItems.length}${newBytes > 0 ? ` · ${formatBytes(newBytes)}` : ''}`}
        </Button>
        <Button
          type="button"
          disabled={queueing || picked.length === 0 || noNetworks}
          onClick={() => void queueDownloads(picked)}
        >
          <Send data-icon="inline-start" />
          {picked.length === 0
            ? 'Download'
            : `Download ${picked.length}${pickedBytes > 0 ? ` · ${formatBytes(pickedBytes)}` : ''}`}
        </Button>
      </div>
    </div>
  )
}
