import { expect, test } from '@playwright/test'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const builds = (version: string): string[] => [
  `finchfetch-${version}-arm64.AppImage`,
  `finchfetch-${version}-arm64.dmg`,
  `finchfetch-${version}-setup.exe`,
  `finchfetch-${version}-setup.exe.blockmap`,
  `finchfetch-${version}-x64.dmg`,
  `finchfetch-${version}-arm64-mac.zip`,
  `finchfetch-${version}-x64-mac.zip`,
  `finchfetch-${version}.aarch64.rpm`,
  `finchfetch-${version}.x86_64.rpm`,
  `finchfetch-${version}-arm64.tar.gz`,
  `finchfetch-${version}-x64.tar.gz`,
  `finchfetch_${version}_amd64.deb`,
  `finchfetch_${version}_arm64.deb`
]

function prepareRelease(root: string, files: string[]): string {
  for (const dir of ['scripts', 'dist']) mkdirSync(join(root, dir), { recursive: true })
  copyFileSync(
    resolve(__dirname, '..', 'scripts/release-notes.mjs'),
    join(root, 'scripts/release-notes.mjs')
  )
  writeFileSync(
    join(root, 'CHANGELOG.md'),
    [
      '# Changelog',
      '',
      '## v1.0.0',
      '',
      'What changed in 1.0.0.',
      '',
      '## v0.9.0',
      '',
      'Older.',
      ''
    ].join('\n')
  )
  for (const file of files) writeFileSync(join(root, 'dist', file), 'build')
  return join(root, 'scripts/release-notes.mjs')
}

test.describe('release artifact selection @smoke', () => {
  test.afterEach(() => {
    rmSync(test.info().outputPath('release'), { recursive: true, force: true })
  })

  test('only this version builds appear in the upload list and release notes', () => {
    const root = test.info().outputPath('release')
    const expected = builds('1.0.0')
    const script = prepareRelease(root, [
      ...expected,
      ...builds('1.0.1'),
      ...builds('0.9.0'),
      'finchfetch_1.0.0_amd64.snap',
      'latest.yml',
      'builder-debug.yml'
    ])
    const files = spawnSync(process.execPath, [script, 'v1.0.0', '--files'], {
      encoding: 'utf-8'
    })
    expect(files.status).toBe(0)
    const listed = files.stdout
      .trim()
      .split('\n')
      .map((path) => path.split('/').at(-1))
    expect(listed.sort()).toEqual([...expected].sort())

    const notes = spawnSync(process.execPath, [script, 'v1.0.0'], { encoding: 'utf-8' })
    expect(notes.status).toBe(0)
    expect(notes.stdout).toContain('What changed in 1.0.0.')
    expect(notes.stdout).not.toContain('Older.')
    expect(notes.stdout).toContain('finchfetch-1.0.0-setup.exe')
    expect(notes.stdout).not.toContain('latest.yml')
  })

  test('a tag without a changelog section fails before building', () => {
    const root = test.info().outputPath('release')
    const script = prepareRelease(root, builds('2.0.0'))
    const result = spawnSync(process.execPath, [script, 'v2.0.0', '--changelog'], {
      encoding: 'utf-8'
    })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('No v2.0.0 section in CHANGELOG.md')
  })
})
