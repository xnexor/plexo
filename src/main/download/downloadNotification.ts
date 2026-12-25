import { dirname, win32 } from 'node:path'

/** The slice of Electron's Notification this module drives, so tests can stand in for it. */
export interface NotificationLike {
  on(event: 'click' | 'close', listener: () => void): void
  on(event: 'failed', listener: (event: unknown, error: string) => void): void
  show(): void
  close(): void
}

export interface DownloadNotification {
  title: string
  body: string
  /** The finished file a click reveals in its folder, selected. Captured when the
   * notification is made, so the click never depends on the download still being in
   * the runtime list or history by the time it comes. */
  revealPath?: string
  /** Shown when the file (or its folder) can't be revealed: a click on it opens FinchFetch. */
  revealFailedTitle?: string
  revealFailedBody?: string
}

export interface DownloadNotifierDeps {
  create(options: { title: string; body: string }): NotificationLike
  isSupported(): boolean
  /** The Settings switch, read at notify time so toggling applies at once. */
  enabled(): boolean
  pathExists(path: string): Promise<boolean>
  showItemInFolder(path: string): void | Promise<void>
  /** Resolves to '' on success, or the OS's reason it couldn't open the path. */
  openPath(path: string): Promise<string>
  showWindow(): void
  reportError(error: unknown): void
}

/**
 * Download notifications and their clicks. Every notification is retained until it is
 * clicked, closed or fails: an unretained Electron Notification can be garbage-collected
 * while its toast is still on screen, taking the click handler with it — the toast then
 * shows, says "click to show in folder", and clicking it does nothing.
 */
export class DownloadNotifier {
  private live = new Set<NotificationLike>()

  constructor(private readonly deps: DownloadNotifierDeps) {}

  notify(notification: DownloadNotification): void {
    if (!this.deps.enabled() || !this.deps.isSupported()) return
    let toast: NotificationLike
    try {
      toast = this.deps.create({ title: notification.title, body: notification.body })
    } catch (error) {
      this.deps.reportError(error)
      return
    }
    this.live.add(toast)
    let handled = false
    const release = (): void => {
      this.live.delete(toast)
    }
    toast.on('close', release)
    toast.on('failed', (_event, error) => {
      release()
      this.deps.reportError(new Error(`Notification failed: ${error}`))
    })
    toast.on('click', () => {
      if (handled) return
      handled = true
      void this.clicked(notification).finally(() => {
        release()
        try {
          toast.close()
        } catch {
          // Already dismissed by the click itself.
        }
      })
    })
    try {
      toast.show()
    } catch (error) {
      release()
      this.deps.reportError(error)
    }
  }

  private async clicked(notification: DownloadNotification): Promise<void> {
    const { revealPath } = notification
    if (!revealPath) {
      this.deps.showWindow()
      return
    }
    try {
      if (await this.deps.pathExists(revealPath)) {
        try {
          await this.deps.showItemInFolder(revealPath)
          return
        } catch (error) {
          // Revealing failed (Explorer refused): fall through to opening the folder,
          // and still report why the file itself couldn't be shown.
          const folder = folderOf(revealPath)
          if (await this.deps.pathExists(folder)) {
            const openError = await this.deps.openPath(folder)
            if (!openError) throw error
          }
          throw error
        }
      }
      // The file moved or was deleted after finishing: its folder is still worth
      // opening, but say so rather than leaving the user hunting for a file that
      // isn't there.
      const folder = folderOf(revealPath)
      if (await this.deps.pathExists(folder)) {
        const error = await this.deps.openPath(folder)
        if (error) throw new Error(error)
        throw new Error(`Downloaded file no longer exists: ${revealPath}`)
      }
      throw new Error(`Downloaded file and its folder no longer exist: ${revealPath}`)
    } catch (error) {
      this.deps.reportError(error)
      if (notification.revealFailedTitle && notification.revealFailedBody) {
        this.notify({
          title: notification.revealFailedTitle,
          body: notification.revealFailedBody
        })
      } else {
        this.deps.showWindow()
      }
    }
  }
}

/** The `explorer.exe` argument that opens a file's folder with the file selected.
 * Electron's shell.showItemInFolder selects the file when FinchFetch is in the foreground
 * (the Finished menu), but from a toast click — FinchFetch minimised, in the background —
 * Windows opens the folder and drops the selection. Asking Explorer itself with
 * /select keeps the selection either way. The path is quoted so spaces and commas in
 * it survive Explorer's own parsing; a Windows file name cannot contain a quote. */
export function explorerSelectArgument(path: string): string {
  return `/select,"${path}"`
}

/** A Windows path's folder even when read on another OS (tests), else the local rule. */
function folderOf(path: string): string {
  return /^[a-zA-Z]:\\/.test(path) || path.includes('\\') ? win32.dirname(path) : dirname(path)
}
