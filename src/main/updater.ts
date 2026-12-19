import { app, Menu, type BrowserWindow } from 'electron'
import type { UpdateState } from '../shared/types'

/**
 * Plexo Babak (personal fork): automatic updates are removed, not merely switched
 * off. Upstream checked the original author's GitHub Releases at launch and every
 * four hours even with "Update automatically" off; this build never checks, never
 * downloads an update and carries no electron-updater. New versions are built and
 * installed by hand from the personal fork.
 */
const state: UpdateState = { status: 'idle', autoUpdate: false }

export function updateState(): UpdateState {
  return state
}

export function setAutoUpdate(on: boolean): void {
  void on
  // Deliberately nothing: updates cannot be turned on in this build.
}

export function checkForUpdates(): void {
  // Deliberately nothing: this build does not phone home for updates.
}

export function downloadUpdate(): void {
  // No update is ever downloaded in this build.
}

export function restartToUpdate(): void {
  // Nothing to restart into: no update is ever staged.
}

export function refreshUpdateMenus(): void {
  setAppMenu()
}

/** Electron's default macOS menu, without any update items. */
function setAppMenu(): void {
  if (process.platform !== 'darwin') return
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      {
        label: app.name,
        submenu: [
          { role: 'about' },
          { type: 'separator' },
          { role: 'services' },
          { type: 'separator' },
          { role: 'hide' },
          { role: 'hideOthers' },
          { role: 'unhide' },
          { type: 'separator' },
          { role: 'quit' }
        ]
      },
      { role: 'fileMenu' },
      { role: 'editMenu' },
      { role: 'viewMenu' },
      { role: 'windowMenu' }
    ])
  )
}

export function startUpdater(window: () => BrowserWindow | null, autoUpdate: boolean): void {
  void window
  void autoUpdate
  setAppMenu()
}
