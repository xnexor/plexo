# FinchFetch

FinchFetch is a desktop download manager for Windows, macOS and Linux. It
downloads over HTTP(S), BitTorrent and Usenet (NZB), captures downloads from
your browser through a companion extension, and can fetch media from your own
Telegram **Saved Messages**.

## Telegram Saved Messages

- Opening Saved Messages scans the whole chat — every page, not a 50-item
  batch — and lists every file that has not been downloaded yet. Scanning
  never starts a download.
- **Download all** queues the complete list. One download runs at a time; the
  rest wait in the queue. Scan and queueing progress are shown, and either can
  be stopped safely.
- A **permanent download ledger** in FinchFetch's app-data folder remembers
  each downloaded file's name, Telegram file identity, size and download date.
  It is separate from the download folder, so deleting or moving files, moving
  the whole folder, or choosing a new empty destination does not make old
  files look new again.
- Already-downloaded files stay hidden. They can be shown deliberately and
  ticked one by one if you really want to download one again.
- FinchFetch ships with **no bundled Telegram credentials**. You sign in with
  your own `api_id` and `api_hash` from
  [my.telegram.org](https://my.telegram.org). Signing in grants FinchFetch
  full access to your Telegram account, even though it reads nothing but
  Saved Messages — see [PRIVACY.md](PRIVACY.md) before signing in.

## Other features

- One-at-a-time download queue with pause (progress is kept), resume and
  cancel.
- Resume of interrupted downloads; incomplete files carry a `.finchfetch`
  suffix until they are complete.
- Browser extension that hands browser downloads to FinchFetch, including the
  cookies and headers the site needs.
- Optional SOCKS5/HTTP proxy route, off by default, and per-network controls.
- Speed limits, scheduling, notifications and a tray icon.

## Privacy

FinchFetch has no analytics, no crash reporting and no automatic updater.
Settings, sessions and the download ledger stay in its app-data folder on
your computer. Details: [PRIVACY.md](PRIVACY.md).

## Installing

See [INSTALL.md](INSTALL.md). FinchFetch does not update itself; install a
newer release over the old one when you choose to upgrade.

## Building from source

```sh
git clone <repository-url> finchfetch
cd finchfetch
npm ci
npm run build
```

`npm run build` type-checks and builds the app. `npm run build:extension`
builds the browser extension. See [CONTRIBUTING.md](CONTRIBUTING.md) for the
test suite and development workflow.

## Security

Please report vulnerabilities privately as described in
[SECURITY.md](SECURITY.md), not in a public issue.

## License and attribution

FinchFetch is released under the [MIT License](LICENSE).

FinchFetch is based on **Plexo** by Anmol Kapil, also MIT-licensed. The
original copyright notice is preserved in [LICENSE](LICENSE). FinchFetch is
not affiliated with or endorsed by Telegram.
