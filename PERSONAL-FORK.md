# Plexo Babak — personal fork

Fork of [anmolkapil/plexo](https://github.com/anmolkapil/plexo) (MIT), based on
commit `f2101a7490777abc9eb7f7818ff1c44656e3748e`, kept in
[github.com/xnexor/plexo](https://github.com/xnexor/plexo).

## What changed

- **Many links at once.** In _New download_, paste direct links one per line
  (words around a link are fine — the link is taken out of the line).
  Duplicates and lines without a link are counted and dropped; each remaining
  link is checked and queued on its own, so one dead link is reported and left
  in the box for a retry instead of stopping the rest. Single-link, magnet,
  torrent and NZB behaviour is unchanged; NZBs still go one at a time.
- **No crash reporting.** The Sentry SDK, its preload/renderer bridges and the
  build-time DSN are removed. Nothing is sent anywhere; the Privacy switch is
  present but permanently off, and there is no first-run consent dialog.
- **No automatic updates.** `electron-updater` and the `publish` feed are
  removed. Upstream checked the original author's GitHub Releases at launch
  and every four hours even with "Update automatically" off; this build never
  checks. New versions are built and installed by hand.
- **Separate identity.** Product name _Plexo Babak_, app id
  `com.plexo.babak`, executable `plexo-babak`, its own user-data folder,
  `plexo-babak://` protocol and browser-bridge ports 19388–19390, so it does
  not touch the original Plexo's settings or Telegram session.
- **Only new Telegram media, never a duplicate download.** The Saved Messages
  list hides anything already downloading or finished, and repeat copies of
  the same file, so it shows just what still needs downloading. A file is
  recognised by Telegram's own file id (the same across forwards), by its
  message, and by name and size. The download manager refuses a duplicate
  again at start — against the running queue, history, an uncapped dedup
  ledger (`telegram-downloaded.json` in the user-data folder, beside history
  and settings, never in the destination folder), and the destination folder
  itself — so a finished file that fell out of the capped history, or was
  downloaded before the ledger existed, is never queued again and saved as
  `name (1)`. The ledger is permanent: each record keeps the file name,
  Telegram's stable file id where known, the size and the download date, and
  no record is ever forgotten — deleting the file, moving it or the whole
  download folder to another disk, emptying the destination, or changing the
  destination folder never makes a downloaded file look new again. Opening
  Saved Messages (or Refresh, or starting a download) first seeds that ledger
  from history and the destination folder — seeding only adds records — and
  hides what it finds, so an upgraded install whose folder is already full
  does not offer the old batches as new either; a `.plexo` staging file hides
  its name at any size while it sits in the destination, but is not a download
  and is not written into the ledger. Same name with a different known size
  is a different file and still downloads. Downloading a recorded file again
  takes the user's explicit choice: tick **Show downloaded**, then tick that
  row. A **Select all** tick above the list
  selects every new item at once. Since babak.12 there is no _Load older_
  button: opening the dialog (or Refresh) pages past the downloaded batches
  by itself until the first 50 undownloaded items show, so the workflow is
  batch by batch — download the shown 50, reopen, and the next undownloaded
  50 is already there.
- **One proxy route (babak.9, fixed in babak.10 and babak.11).** Telegram (the main client and every download
  connection) and HTTP/NZB downloads all take a single configurable proxy —
  SOCKS5 `127.0.0.1:10808` (v2rayN's local inbound) by default, in
  _Settings → All downloads → Proxy_. With TUN off and Clear system proxy in
  v2rayN, only Plexo is tunneled and the rest of the computer, Iranian sites
  included, stays direct; Saved Messages loads and downloads run without a TUN
  card. No interface binding anywhere. Turning the proxy off means direct
  connections, for use with TUN on. Per-network proxies from older versions are
  ignored; queue, Finished, folder and the Telegram session survive the upgrade.
  Torrents are not proxied and still use every network left on. Since babak.11,
  with the proxy on, every network may be off in Settings and Telegram/HTTP/NZB
  downloads still start and keep running through the proxy (a present network is
  only their label/limits carrier); torrents, and everything with the proxy off,
  still need a network on. Photos, whose
  size Telegram does not say ahead of time, end on their short final chunk
  instead of failing with OFFSET_INVALID.
- **Quiet by default (babak.13).** Download notifications — the complete/
  failure toasts and the tray notice — are off unless turned on in
  _Settings → All downloads → Download notifications_. Turning them on
  restores the toasts, click-to-reveal included.
- **QR sign-in with two-step verification (babak.14).** Scanning the QR for
  an account with 2FA now moves on to the password step instead of stopping
  on a red "Account has 2FA enabled." (GramJS rethrows that as a plain
  Error, not SESSION_PASSWORD_NEEDED). HTTP CONNECT through the proxy also
  brackets IPv6 targets, and SOCKS5 accepts IPv6 targets, so Telegram DC
  IPv6 addresses connect instead of failing to parse at the proxy.
- **Failed Telegram downloads retry in place (babak.15).** A Telegram
  download that failed before its first byte — the session signing out, say —
  now offers Retry like a partly-downloaded one, instead of "Download again"
  opening _New download_ with its `telegram://saved-messages/…` link (which
  removed the entry from Needs attention and could not start over from
  there). A whole failed batch can be selected and retried at once.
- **A dead download connection no longer signs you out (babak.17).** babak.16
  logged the exact sign-out cause (`telegram-auth-loss.log`): the file-DC
  sender keys died (`AUTH_KEY_UNREGISTERED`, file DC4, main DC1) and the app
  cleared the whole session without checking the main connection. Now the
  client lifecycle is serialized (no duplicate clients on one auth key),
  file senders live in one shared per-DC pool capped at the chosen reader
  count and reused across downloads (abandoned creations are disconnected,
  never leaked), and a file-DC auth error probes the main connection first:
  alive means the pool is rebuilt and the chunk retried with the session
  kept; only a main-DC auth rejection signs out, once, with one log line.
  Secret-free diagnostics counters join the same log.
- **A dead tunnel no longer churns connections or fakes a sign-out (babak.18).**
  babak.17's live test kept the session (main probes alive, recoveries logged)
  but downloads still stalled at zero and reopening on the dead tunnel showed
  the sign-in/QR dialog. Causes, all in the fork's recovery paths: every
  transient chunk failure evicted its sender, fighting GramJS's own
  auto-reconnect and minting a replacement (connect + authorization
  export/import) per reader per drop; stall/reset/resume dropped the whole
  pool; creations stormed in parallel with no cooldown; a failed creation
  fell back to GramJS's shared sender, whose internal retry loop ran
  orphaned; and GramJS's bad-auth-key handler silently wiped the DC's shared
  auth key from the session under the other senders. Now transient failures
  keep the sender (retiring only after repeated failures with no chunk
  landing), stall recovery keeps the pool, creations are gated per DC with
  doubling cooldown after failures, exactly one creation mints a DC's auth
  key, the key is cleared once by our own recovery instead of racily by
  GramJS, and a stored session that cannot be reached shows 'unreachable'
  with a Retry (and backoff auto-retry) instead of sign-in — QR only when
  Telegram itself rejects the session or none is stored.
- **Telegram connection drops recover.** A dropped or timed-out connection is
  dropped from the pool and rebuilt instead of being retried until the reader
  gives up; building a connection and locating the file are time-bounded, a
  dead main client is reconnected (or rebuilt from the same session) instead
  of hanging every download at zero, a reader that still gives up is replaced
  while the others carry on, and the real failure reason is shown instead of
  a bare "Aborted". Restarting the app is no longer the fix. A stall watchdog covers
  the waits no error reaches — a source still opening, a reference refresh, a disk
  write, the one reader holding the last block: 45 s with no byte written (paused,
  all-networks-off and rate-limit waits don't count) retires the readers, drops the
  connections and starts a fresh pool with every block's progress kept, backing off
  between fruitless rebuilds and failing resumable after six instead of looping.
- **Completion notification click.** The toast is retained until clicked or closed
  (an unretained Electron Notification can be collected while still on screen, losing
  its click handler), carries the finished file's path itself, and reveals the file
  selected in Explorer; if the file moved, its folder opens and a second toast says
  so instead of the click doing nothing.
- **Pause all / Resume all.** One click in the downloads header pauses the
  whole queue (progress kept) or resumes everything paused.
- **One download at a time.** Downloads-at-once is pinned to 1 (default and
  maximum), so a count saved by an older version loads as 1 and Resume all
  queues the rest instead of starting everything at once; each next download
  starts automatically when the running one finishes or is paused.
- **Networks in Settings.** _Settings → All downloads → Networks_ lists every
  network with an on/off switch (each network's own page has the same switch),
  sharing the one saved selection with _New download_ and applying to Telegram
  downloads too. A network the saved selection never covered — a new adapter,
  or one Windows renumbered, like the Huawei modem going from Ethernet 7 to
  Ethernet 6 — starts off until turned on there, instead of joining downloads
  unnoticed; with no saved selection yet, everything starts on. All networks
  off is said plainly and nothing starts. Saving the selection also applies it to
  downloads already running or paused — a network switched off there stops being used
  by them too (what it already delivered stays credited to it), and switching one back
  on makes it available again without starting a new download.
- **Telegram connections per download.** _Settings → All downloads_ picks 4, 8
  (the default, upstream's fixed count), 12 or 16 Telegram readers per download,
  applied to running downloads too: raising adds readers, lowering retires the
  extras with their progress kept. 12 measured faster (2026-12-20: 8 gave
  ~1.2 MB/s, 12 ~1.6 MB/s, 16 no better) but stays opt-in since babak.17; 4 is
  the calm setting for fragile networks. The speed meter averages over ten seconds:
  1 MiB Telegram chunks over a high-latency tunnel land in bursts seconds apart, and
  a shorter window read 0 B/s between them while progress kept jumping.
- **Default folder on Windows.** With an `E:` drive present, downloads fall
  back to `E:\twitter bot`. A folder picked in the app still wins.

## Telegram

Mostly unchanged from upstream: the app only ever reads Saved Messages (the `'me'`
peer), downloads file chunks, and stores the session sealed with the OS
safe-storage. The session itself is still a full-account session — Telegram
offers no Saved-Messages-only key — so sign in only with the secondary
account (Biboy), never the main one, and enter your own `api_id`/`api_hash`
from my.telegram.org. No credentials are baked into this build.

## Build

```sh
npm ci
npm run typecheck
npm run lint
npm run build
```

Windows installer: run the **Windows build (Plexo Babak)** workflow
(`.github/workflows/windows-build.yml`) on GitHub, or on a Windows machine:

```sh
npm ci
npm run build:win
```

The installer is unsigned, so Windows SmartScreen asks first
(_More info → Run anyway_), exactly like the upstream build.
