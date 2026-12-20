import type { DownloadNetwork, NetworkPreferences } from './types'

/** Moves what's saved under a network's device name to its id, for a network whose id has since
 * stopped being that name (a USB adapter is now known by its serial), so its name, limits and
 * proxy aren't lost. Nothing moves onto an id that already has settings. Hands back `preferences`
 * itself when nothing moved. */
export function carryOverDevicePreferences(
  preferences: NetworkPreferences,
  networks: { id: string; device: string }[]
): NetworkPreferences {
  let result = preferences
  for (const { id, device } of networks) {
    if (id === device || !result[device] || result[id]) continue
    const { [device]: moved, ...others } = result
    result = { ...others, [id]: moved }
  }
  return result
}

/** Whether the user has ever saved a network selection (in Settings, or by starting a
 * download): a saved selection records every network it covered explicitly, `off: false`
 * for the ones left on. Settings from before selections were saved that way only ever
 * recorded the networks left out (`off: true`), so they don't count — their networks keep
 * behaving as they did until the selection is saved once in the new way. */
export function hasSavedNetworkSelection(preferences: NetworkPreferences): boolean {
  return Object.values(preferences).some((preference) => preference.off === false)
}

/** Whether downloads may use this network. A network the saved selection never covered —
 * a new adapter, or one Windows renumbered (Ethernet 7 becoming Ethernet 6) — starts off
 * once a selection has been saved, so it can't join downloads unnoticed; the user turns
 * it on in Settings. With no saved selection (a fresh install, or settings from before
 * selections were saved explicitly) every network starts on, so nobody is left with none. */
export function isNetworkEnabled(preferences: NetworkPreferences, id: string): boolean {
  const off = preferences[id]?.off
  if (off !== undefined) return !off
  return !hasSavedNetworkSelection(preferences)
}

/** Whether the saved selection explicitly left this network on. A network that turns up
 * mid-download joins it only then: with no saved selection every network may be used by a
 * download started now (see isNetworkEnabled), but one appearing during a download starts
 * off for the user to switch on, rather than joining unnoticed. */
export function isNetworkExplicitlyEnabled(preferences: NetworkPreferences, id: string): boolean {
  return preferences[id]?.off === false
}

/** The ids downloads may use, of the networks currently present. */
export function enabledNetworkIds(preferences: NetworkPreferences, ids: string[]): string[] {
  return ids.filter((id) => isNetworkEnabled(preferences, id))
}

/** Records a selection explicitly for every network it covers — `off: false` for the ones
 * left on, not just `off: true` for the ones left out — which is what marks the selection
 * as saved (see hasSavedNetworkSelection). Other preferences (name, limits, proxy) stay. */
export function withNetworkSelection(
  preferences: NetworkPreferences,
  ids: string[],
  enabledIds: string[]
): NetworkPreferences {
  const result = { ...preferences }
  for (const id of ids) {
    result[id] = { ...result[id], off: !enabledIds.includes(id) }
  }
  return result
}

/** Applies the saved Settings selection to one existing download's networks, in place:
 * a network switched off in Settings stops being On for that download too (not only for
 * downloads started afterwards), and one switched on becomes available to it again.
 * What each network already delivered stays — the chunk history keeps its colours.
 * Says whether anything changed. */
export function applyNetworkSelection(
  networks: DownloadNetwork[],
  preferences: NetworkPreferences
): boolean {
  let changed = false
  for (const network of networks) {
    const enabled = isNetworkEnabled(preferences, network.id)
    if (network.enabled !== enabled) {
      network.enabled = enabled
      changed = true
    }
    if (!enabled && network.status !== 'off') {
      network.status = 'off'
      network.speedBytesPerSec = 0
      changed = true
    }
  }
  return changed
}

/** Whether two saved selections differ in what downloads may use — the only part of
 * network preferences that existing downloads must be re-synced for. */
export function networkSelectionChanged(
  before: NetworkPreferences,
  after: NetworkPreferences
): boolean {
  const ids = new Set([...Object.keys(before), ...Object.keys(after)])
  // A first saved selection also flips unknown networks from on to off.
  if (hasSavedNetworkSelection(before) !== hasSavedNetworkSelection(after)) return true
  for (const id of ids) {
    if (isNetworkEnabled(before, id) !== isNetworkEnabled(after, id)) return true
  }
  return false
}
