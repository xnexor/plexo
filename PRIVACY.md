# Privacy

FinchFetch is a local desktop app. It has **no analytics, no crash reporting
and no automatic updater**, and it sends nothing to the FinchFetch project.

## What stays on your computer

In FinchFetch's app-data folder:

- Settings (destination folder, proxy, speed limits, networks, schedule).
- Download history and queue state.
- The permanent Telegram download ledger (`telegram-downloaded.json`): for
  each downloaded Saved Messages file, its name, Telegram file identity, size
  and download date. The ledger is what stops already-downloaded files from
  being offered again after files or folders are moved or deleted. Deleting
  it makes FinchFetch forget that history.
- Your Telegram session and your own `api_id`/`api_hash`, sealed with your OS
  keychain where one is available.
- Proxy and Usenet passwords, likewise sealed where possible. A proxy
  password that cannot be sealed is kept only until FinchFetch quits.

## Telegram

FinchFetch is an unofficial Telegram client. Signing in grants it **full
access to your Telegram account** — that is how Telegram sign-in works — even
though FinchFetch reads nothing but your Saved Messages and downloads only
the media you select. Only sign in on a computer you trust, and review your
active sessions in Telegram's settings if you ever stop using FinchFetch.

FinchFetch ships with no bundled Telegram credentials: you provide your own
`api_id`/`api_hash` from my.telegram.org, and they are stored only locally.

## Network traffic

FinchFetch connects only to what your downloads need: the servers hosting
your files, torrent peers and trackers, your Usenet provider, and Telegram.
If you enable the proxy route, Telegram and HTTP downloads go through your
proxy. Torrent traffic reveals your IP address to peers, as with any torrent
client.

## Browser extension

The companion extension hands downloads you start in the browser to
FinchFetch over a local connection on `127.0.0.1`. For a captured download it
passes the URL plus the cookies and headers that site requires, so the
download works as it would have in the browser. The extension stores its own
settings (such as sites whose downloads stay in the browser) in browser
storage. Nothing is sent anywhere else.

## Deleting your data

Quit FinchFetch and delete its app-data folder to remove settings, sessions,
history and the ledger. Downloaded files in your destination folder are
yours and are not touched.
