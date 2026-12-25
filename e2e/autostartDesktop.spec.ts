import { expect, test } from '@playwright/test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  formatLinuxExecLine,
  readLinuxDesktopEntry,
  refreshLinuxDesktopEntry,
  writeLinuxDesktopEntry
} from '../src/main/autostartDesktop'

test.describe('Linux autostart desktop entries @smoke', () => {
  let dir: string
  let desktop: string
  test.beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'finchfetch-desktop-'))
    desktop = join(dir, 'finchfetch.desktop')
  })
  test.afterEach(() => rm(dir, { recursive: true, force: true }))

  test('repair preserves desktop restrictions, delay, comments and extra arguments', async () => {
    const original =
      '# user configuration\n[Desktop Entry]\nType=Application\nName=My FinchFetch\n' +
      'Exec="/old/FinchFetch.AppImage" --hidden --ozone-platform=wayland "two words"\n' +
      'OnlyShowIn=KDE;\nX-GNOME-Autostart-Delay=15\n'
    await writeFile(desktop, original)
    await refreshLinuxDesktopEntry(desktop, '/new/FinchFetch.AppImage')
    expect(await readFile(desktop, 'utf8')).toBe(
      original.replace('/old/FinchFetch.AppImage', '/new/FinchFetch.AppImage')
    )
  })

  test('changing minimized removes only standalone startup flags', async () => {
    await writeFile(
      desktop,
      '[Desktop Entry]\nType=Application\nExec="/apps/FinchFetch.AppImage" --hidden --minimized "keep --hidden text"\nOnlyShowIn=KDE;\n'
    )
    await writeLinuxDesktopEntry(desktop, '/apps/FinchFetch.AppImage', false)
    const updated = await readFile(desktop, 'utf8')
    expect(updated).toContain('Exec="/apps/FinchFetch.AppImage" "keep --hidden text"')
    expect(updated).toContain('OnlyShowIn=KDE;')
  })

  test('desktop actions do not disable the main entry or supply its command', async () => {
    await writeFile(
      desktop,
      '[Desktop Entry]\nType=Application\nExec="/apps/FinchFetch.AppImage"\n' +
        '[Desktop Action Hidden]\nHidden=true\nExec="/other/tool" --hidden\n'
    )
    expect(readLinuxDesktopEntry(desktop)).toMatchObject({ enabled: true, startMinimized: false })
    await refreshLinuxDesktopEntry(desktop, '/new/FinchFetch.AppImage')
    expect(await readFile(desktop, 'utf8')).toContain('Hidden=true\nExec="/other/tool" --hidden')
  })

  test('a filename containing a flag is not a minimized argument', async () => {
    await writeLinuxDesktopEntry(desktop, '/apps/FinchFetch --hidden build.AppImage', false)
    expect(readLinuxDesktopEntry(desktop)?.startMinimized).toBe(false)
  })

  test('explicit enable preserves metadata while clearing desktop disablement', async () => {
    await writeFile(
      desktop,
      '[Desktop Entry]\nType=Application\nExec="/apps/FinchFetch.AppImage" --custom\nHidden=true\nX-GNOME-Autostart-enabled=false\nOnlyShowIn=KDE;\n'
    )
    await writeLinuxDesktopEntry(desktop, '/apps/FinchFetch.AppImage', true)
    expect(readLinuxDesktopEntry(desktop)?.enabled).toBe(true)
    expect(await readFile(desktop, 'utf8')).toContain('--custom')
    expect(await readFile(desktop, 'utf8')).toContain('OnlyShowIn=KDE;')
  })

  test('startup repair neither enables disabled entries nor creates absent entries', async () => {
    expect(await refreshLinuxDesktopEntry(desktop, '/new/FinchFetch.AppImage')).toBe(false)
    const disabled =
      '[Desktop Entry]\nType=Application\nExec="/old/FinchFetch.AppImage"\nHidden=true\n'
    await writeFile(desktop, disabled)
    expect(await refreshLinuxDesktopEntry(desktop, '/new/FinchFetch.AppImage')).toBe(false)
    expect(await readFile(desktop, 'utf8')).toBe(disabled)
  })

  test('malformed or command-less entries are not reported as enabled', async () => {
    for (const content of [
      '',
      'garbage',
      '[Desktop Entry]\nType=Application\n',
      '[Desktop Entry]\nType=Link\nExec=finchfetch\n'
    ]) {
      await writeFile(desktop, content)
      expect(readLinuxDesktopEntry(desktop)?.enabled ?? false).toBe(false)
    }
  })

  test('an explicit enable repairs a disabled override with no Exec command', async () => {
    await writeFile(desktop, '[Desktop Entry]\nHidden=true\nOnlyShowIn=KDE;\n')
    await writeLinuxDesktopEntry(desktop, '/apps/FinchFetch.AppImage', true)
    expect(readLinuxDesktopEntry(desktop)).toMatchObject({ enabled: true, startMinimized: true })
    expect(await readFile(desktop, 'utf8')).toContain('OnlyShowIn=KDE;')
  })

  test('repair updates a matching TryExec guard but preserves an unrelated guard', async () => {
    const original =
      '[Desktop Entry]\nType=Application\nExec="/old/FinchFetch.AppImage" --hidden\nTryExec=/old/FinchFetch.AppImage\n'
    await writeFile(desktop, original)
    await refreshLinuxDesktopEntry(desktop, '/new/FinchFetch.AppImage')
    expect(await readFile(desktop, 'utf8')).toContain('TryExec=/new/FinchFetch.AppImage')
    await writeFile(
      desktop,
      original.replace('TryExec=/old/FinchFetch.AppImage', 'TryExec=/usr/bin/another-prerequisite')
    )
    await refreshLinuxDesktopEntry(desktop, '/new/FinchFetch.AppImage')
    expect(await readFile(desktop, 'utf8')).toContain('TryExec=/usr/bin/another-prerequisite')
  })

  test('Exec encoding survives both desktop-string and command-line decoding', () => {
    const executable = '/apps/FinchFetch \\ " $ ` 100%.AppImage'
    const encoded = formatLinuxExecLine(executable, false)
    // Desktop Entry spec: string unescaping precedes Exec quote unescaping and %% expansion.
    const stringValue = encoded.replace(
      /\\([\\sntr])/g,
      (_, c: string) => ({ '\\': '\\', s: ' ', n: '\n', t: '\t', r: '\r' })[c]!
    )
    expect(encoded).toContain('\\'.repeat(4))
    const argument = stringValue.slice(1, -1).replace(/\\(.)/gs, '$1').replace(/%%/g, '%')
    expect(argument).toBe(executable)
  })
})
