import { expect, test } from '@playwright/test'
import {
  DownloadNotifier,
  explorerSelectArgument,
  type NotificationLike
} from '../src/main/download/downloadNotification'

class FakeNotification implements NotificationLike {
  shown = false
  closed = false
  private listeners = new Map<string, ((...args: never[]) => void)[]>()

  constructor(readonly options: { title: string; body: string }) {}

  on(event: string, listener: (...args: never[]) => void): void {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener])
  }

  show(): void {
    this.shown = true
  }

  close(): void {
    this.closed = true
    this.emit('close')
  }

  click(): void {
    this.emit('click')
  }

  private emit(event: string): void {
    for (const listener of this.listeners.get(event) ?? []) listener()
  }
}

interface Harness {
  notifier: DownloadNotifier
  toasts: FakeNotification[]
  revealed: string[]
  opened: string[]
  errors: unknown[]
  complete: (revealPath: string) => void
  windowShown: () => number
  setEnabled: (enabled: boolean) => void
}

function harness(
  existing: string[],
  options: { revealThrows?: boolean; revealRejects?: boolean; enabled?: boolean } = {}
): Harness {
  const toasts: FakeNotification[] = []
  const revealed: string[] = []
  const opened: string[] = []
  const errors: unknown[] = []
  let windowShown = 0
  let enabled = options.enabled ?? true
  const notifier = new DownloadNotifier({
    create: (toastOptions) => {
      const toast = new FakeNotification(toastOptions)
      toasts.push(toast)
      return toast
    },
    isSupported: () => true,
    enabled: () => enabled,
    pathExists: async (path) => existing.includes(path),
    showItemInFolder: (path): void | Promise<void> => {
      if (options.revealThrows) throw new Error('Explorer refused')
      if (options.revealRejects) return Promise.reject(new Error('explorer.exe could not start'))
      revealed.push(path)
    },
    openPath: async (path) => {
      opened.push(path)
      return ''
    },
    showWindow: () => {
      windowShown += 1
    },
    reportError: (error) => errors.push(error)
  })
  const complete = (revealPath: string): void =>
    notifier.notify({
      title: 'Download complete',
      body: '087.mp4 has finished downloading. Click to show in folder.',
      revealPath,
      revealFailedTitle: "Couldn't show the download",
      revealFailedBody: '087.mp4 may have moved or been deleted. Click to open Plexo.'
    })
  return {
    notifier,
    toasts,
    revealed,
    opened,
    errors,
    complete,
    windowShown: () => windowShown,
    setEnabled: (next) => {
      enabled = next
    }
  }
}

test.describe('download notification click @smoke', () => {
  test('clicking the completion toast reveals the file in its folder', async () => {
    const file = 'E:\\twitter bot\\087.mp4'
    const { toasts, revealed, errors, complete } = harness([file])
    complete(file)
    expect(toasts).toHaveLength(1)
    expect(toasts[0].shown).toBe(true)
    toasts[0].click()
    await expect.poll(() => revealed).toEqual([file])
    expect(errors).toEqual([])
    // A second click does not reveal again.
    toasts[0].click()
    await expect.poll(() => revealed).toEqual([file])
  })

  test('a moved file opens its folder and says it could not be shown', async () => {
    const folder = 'E:\\twitter bot'
    const { toasts, revealed, opened, errors, complete } = harness([folder])
    complete(`${folder}\\087.mp4`)
    toasts[0].click()
    await expect.poll(() => opened).toEqual([folder])
    expect(revealed).toEqual([])
    expect(errors).toHaveLength(1)
    // The failure is told to the user, not swallowed.
    await expect.poll(() => toasts).toHaveLength(2)
    expect(toasts[1].options.title).toBe("Couldn't show the download")
  })

  test('a missing folder reports the failure and offers Plexo instead', async () => {
    const { toasts, opened, errors, complete, windowShown } = harness([])
    complete('E:\\twitter bot\\087.mp4')
    toasts[0].click()
    await expect.poll(() => toasts).toHaveLength(2)
    expect(opened).toEqual([])
    expect(errors).toHaveLength(1)
    toasts[1].click()
    await expect.poll(() => windowShown()).toBe(1)
  })

  test('Explorer refusing the reveal falls back to opening the folder', async () => {
    const file = 'E:\\twitter bot\\087.mp4'
    const { toasts, opened, errors, complete } = harness([file, 'E:\\twitter bot'], {
      revealThrows: true
    })
    complete(file)
    toasts[0].click()
    await expect.poll(() => opened).toEqual(['E:\\twitter bot'])
    expect(errors).toHaveLength(1)
    await expect.poll(() => toasts).toHaveLength(2)
  })

  test('explorer.exe failing to start falls back to opening the folder', async () => {
    const file = 'E:\\twitter bot\\087.mp4'
    const { toasts, opened, errors, complete } = harness([file, 'E:\\twitter bot'], {
      revealRejects: true
    })
    complete(file)
    toasts[0].click()
    await expect.poll(() => opened).toEqual(['E:\\twitter bot'])
    expect(errors).toHaveLength(1)
    await expect.poll(() => toasts).toHaveLength(2)
  })

  test('the Explorer /select argument quotes spaces and commas in the path', () => {
    expect(explorerSelectArgument('E:\\twitter bot\\087.mp4')).toBe(
      '/select,"E:\\twitter bot\\087.mp4"'
    )
    expect(explorerSelectArgument('E:\\my videos, new\\a, b.mp4')).toBe(
      '/select,"E:\\my videos, new\\a, b.mp4"'
    )
  })

  test('with notifications off, complete and failure toasts are suppressed', () => {
    const { notifier, toasts, complete } = harness([], { enabled: false })
    complete('E:\\twitter bot\\087.mp4')
    notifier.notify({ title: 'Download failed', body: '087.mp4: connection dropped' })
    expect(toasts).toHaveLength(0)
  })

  test('turning notifications on shows toasts again, off suppresses them', () => {
    const { toasts, complete, setEnabled } = harness([], { enabled: false })
    complete('E:\\twitter bot\\087.mp4')
    expect(toasts).toHaveLength(0)
    setEnabled(true)
    complete('E:\\twitter bot\\087.mp4')
    expect(toasts).toHaveLength(1)
    expect(toasts[0].shown).toBe(true)
    setEnabled(false)
    complete('E:\\twitter bot\\088.mp4')
    expect(toasts).toHaveLength(1)
  })

  test('a plain notification click opens Plexo', async () => {
    const { notifier, toasts, windowShown } = harness([])
    notifier.notify({ title: 'Download failed', body: '087.mp4: connection dropped' })
    toasts[0].click()
    await expect.poll(() => windowShown()).toBe(1)
  })
})
