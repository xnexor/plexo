# Contributing to FinchFetch

Thanks for helping. FinchFetch is an Electron app (TypeScript, React) with a
companion browser extension.

## Setup

```sh
git clone <repository-url> finchfetch
cd finchfetch
npm ci
npm run dev
```

## Checks

Run these before opening a pull request:

```sh
npm run typecheck
npm run lint
npm run format:check
npm run build:app
npm run build:extension
```

End-to-end tests (Playwright driving the real Electron app) live in `e2e/`:

```sh
npx playwright test e2e/telegramSavedAll.spec.ts   # one spec
npx playwright test                                # the full suite
```

On a headless Linux machine, run them under `xvfb-run -a`.

## Ground rules

- **No bundled Telegram credentials.** FinchFetch must never ship an
  `api_id`/`api_hash`; users bring their own. Never commit real credentials,
  sessions, tokens or personal data.
- **The permanent download ledger is a promise.** Already-downloaded Saved
  Messages files must not be offered or downloaded again because history was
  capped, files were deleted/moved, the destination changed or the whole
  folder moved. Re-download is only by explicit user choice. Changes here
  need tests covering those cases.
- **One download at a time.** The queue runs a single active download; pause
  keeps progress and hands the turn to the next item.
- **Saved Messages only.** FinchFetch reads no other Telegram chat.
- Keep personal names, paths and accounts out of code, tests and docs.

## Releases

Releases are cut from `v<version>` tags. The release workflow builds the
platform artifacts and drafts a GitHub release whose notes come from the
matching `CHANGELOG.md` section (see `scripts/release-notes.mjs`). Add a
changelog entry for user-visible changes. FinchFetch has no automatic
updater, so there are no update-channel files to publish.

## License

Contributions are accepted under the [MIT License](LICENSE). FinchFetch is
based on Plexo by Anmol Kapil; keep the attribution in `LICENSE` and the
README intact.
