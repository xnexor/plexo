# Changelog

## v1.0.0

First public release of FinchFetch, a desktop download manager based on
Plexo (MIT, by Anmol Kapil).

- Telegram Saved Messages: opening the dialog scans the whole chat and lists
  every not-yet-downloaded file, with scan progress and a safe stop.
  **Download all** queues the complete list; one download runs at a time.
- Permanent download ledger in the app-data folder: already-downloaded files
  stay remembered even if files or the whole download folder are moved or
  deleted, or the destination changes. Re-download only by explicit choice.
- No bundled Telegram credentials — sign in with your own `api_id`/`api_hash`.
- HTTP(S), BitTorrent and Usenet (NZB) downloads with a one-at-a-time queue,
  pause/resume, speed limits, scheduling and an optional proxy route.
- Browser extension that captures browser downloads.
- No analytics, no crash reporting, no automatic updater.
- First launch migrates settings, session, history, queue and ledger from a
  pre-rename build's app-data folder, leaving the old folder untouched.
