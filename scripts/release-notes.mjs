#!/usr/bin/env node
// Builds a GitHub Release body and upload list from CHANGELOG.md and dist/.
//
//   node scripts/release-notes.mjs v1.0.0              release body: the v1.0.0
//                                                     CHANGELOG.md section, then
//                                                     a downloads table
//   node scripts/release-notes.mjs v1.0.0 --files      files to upload, one per line
//   node scripts/release-notes.mjs v1.0.0 --changelog  just the changelog section;
//                                                     fails when there isn't one
//
// FinchFetch has no automatic updater, so there are no latest*.yml channel
// files to publish. Only artifacts electron-builder names for this exact
// version are listed; anything else left in dist/ is ignored.
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const [tag, arg] = process.argv.slice(2)
if (!tag || !/^v\d/.test(tag)) {
  console.error('usage: release-notes.mjs <tag, e.g. v1.0.0> [--files | --changelog]')
  process.exit(2)
}

const root = fileURLToPath(new URL('../', import.meta.url))
const changelog = readFileSync(join(root, 'CHANGELOG.md'), 'utf-8')
const heading = new RegExp(`^## ${tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`, 'm')
const start = changelog.search(heading)
if (start === -1) {
  console.error(`No ${tag} section in CHANGELOG.md — add one, then tag again.`)
  process.exit(1)
}
const rest = changelog.slice(start)
const next = rest.slice(3).search(/^## /m)
const section = (next === -1 ? rest : rest.slice(0, next + 3)).trim()
const whatsNew = section.replace(/^## [^\n]*\n?/, "## What's new\n")
if (arg === '--changelog') {
  console.log(whatsNew)
  process.exit(0)
}

const version = tag.slice(1)
const escaped = version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
// electron-builder names (see electron-builder.yml): finchfetch-<version>-setup.exe,
// finchfetch-<version>-<arch>.(dmg|AppImage|tar.gz), finchfetch-<version>-<arch>-mac.zip,
// finchfetch_<version>_<arch>.deb, finchfetch-<version>.<arch>.rpm, plus .blockmap files.
const artifactName = new RegExp(
  `^finchfetch[-_]${escaped}(?:[-_](?:setup|x64|x86_64|amd64|arm64)(?:-mac)?\\.(?:tar\\.gz|exe|dmg|zip|AppImage|deb)|\\.(?:x86_64|aarch64)\\.rpm)(?:\\.blockmap)?$`
)
const dist = join(root, 'dist')
let names = []
try {
  names = readdirSync(dist)
} catch {
  names = []
}
const files = names
  .filter((name) => artifactName.test(name))
  .sort()
  .map((name) => ({ name, path: join(dist, name), size: statSync(join(dist, name)).size }))

if (files.length === 0) {
  console.error(
    `No ${version} builds in dist/ — run the build:mac, build:win and build:linux scripts.`
  )
  process.exit(1)
}

if (arg === '--files') {
  console.log(files.map((file) => file.path).join('\n'))
} else {
  const formatSize = (bytes) =>
    bytes >= 1024 * 1024
      ? `${(bytes / (1024 * 1024)).toFixed(1)} MB`
      : `${Math.max(1, Math.round(bytes / 1024))} KB`
  const table = [
    '## Downloads',
    '',
    '| File | Size |',
    '| --- | ---: |',
    ...files.map((file) => `| \`${file.name}\` | ${formatSize(file.size)} |`),
    '',
    'FinchFetch does not update itself; install a newer release over the old one to upgrade.'
  ].join('\n')
  console.log(`${whatsNew}\n\n${table}`)
  console.error(`${files.length} files: ${files.map((file) => file.name).join(', ')}`)
}
