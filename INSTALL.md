# Installing FinchFetch

FinchFetch does not update itself. Download a release build for your platform
and install it; to upgrade later, install the newer release over the old one.
Your settings, queue, history and permanent download ledger live in the
app-data folder and are kept across upgrades.

## Windows

Run `finchfetch-<version>-setup.exe` and follow the installer. You can choose
the install folder. If Windows SmartScreen warns about an unrecognized app,
that means the build is not code-signed; only continue if you obtained it
from a source you trust and, when a checksum is published with the release,
it matches.

## macOS

Open the `.dmg` for your architecture and drag FinchFetch to Applications, or
unpack the `.zip`. If Gatekeeper blocks the first launch of an unsigned or
un-notarized build, open it once via right-click → Open, and only if you
trust the source.

## Linux

Use the AppImage (make it executable first), the `.deb`/`.rpm` package, or
unpack the `.tar.gz` and run `./finchfetch`.

## First launch and upgrading from a pre-rename build

FinchFetch keeps its data in a `FinchFetch` folder inside your OS app-data
directory (on Windows, typically `%APPDATA%\FinchFetch`).

If you used an earlier, pre-rename build of this app, close it completely
before launching FinchFetch for the first time. On first launch FinchFetch
copies your existing settings, Telegram sign-in, history, queue and permanent
download ledger from the old app-data folder into the new one. The old folder
is left untouched, so the old build still works if you go back. Nothing is
copied if FinchFetch already has data of its own.

Two things are not migrated automatically:

- **Start-at-login:** if the old build was set to start at login, turn that
  off in the old build (or remove its login entry) and enable it in
  FinchFetch instead, so the old build does not launch beside the new one.
- **Browser extension:** install the FinchFetch extension build; an extension
  built for the old app name will not talk to FinchFetch.

Depending on your OS keychain, saved secrets (Telegram session, proxy or
Usenet passwords) may need to be entered again after the rename. FinchFetch
keeps the stored values rather than deleting them; sign in again if asked.

## Telegram sign-in

FinchFetch contains no bundled Telegram credentials. Create your own
`api_id`/`api_hash` at [my.telegram.org](https://my.telegram.org) and enter
them in the Telegram dialog. Read [PRIVACY.md](PRIVACY.md) first: signing in
grants full account access, even though FinchFetch only reads Saved Messages.

## Uninstalling

Uninstalling the app does not necessarily delete the app-data folder. Delete
the `FinchFetch` app-data folder yourself if you want settings, sessions and
the permanent download ledger gone. Note that deleting the ledger means
FinchFetch forgets what was already downloaded, so Saved Messages files may
be offered as new again after a reinstall.
