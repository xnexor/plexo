import { expect, test } from '@playwright/test'
import {
  enabledNetworkIds,
  hasSavedNetworkSelection,
  isNetworkEnabled,
  withNetworkSelection
} from '../src/shared/networkPreferences'

test.describe('network selection @smoke', () => {
  test('a fresh install has every network on', () => {
    expect(hasSavedNetworkSelection({})).toBe(false)
    expect(isNetworkEnabled({}, 'singbox_tun')).toBe(true)
    expect(enabledNetworkIds({}, ['a', 'b'])).toEqual(['a', 'b'])
  })

  test('settings from before explicit selections keep behaving as they did', () => {
    // Only the networks left out were recorded; the rest were on, and stay on until the
    // selection is saved once in Settings or by starting a download.
    const legacy = { 'Ethernet 7': { off: true } }
    expect(hasSavedNetworkSelection(legacy)).toBe(false)
    expect(isNetworkEnabled(legacy, 'Ethernet 7')).toBe(false)
    expect(isNetworkEnabled(legacy, 'singbox_tun')).toBe(true)
  })

  test('a renumbered adapter starts off once a selection has been saved', () => {
    const saved = withNetworkSelection(
      { 'Ethernet 7': { off: true } },
      ['singbox_tun', 'singbox_tun2', 'singbox_tun3', 'Ethernet 7'],
      ['singbox_tun', 'singbox_tun2', 'singbox_tun3']
    )
    expect(hasSavedNetworkSelection(saved)).toBe(true)
    // The Huawei modem comes back as Ethernet 6: unknown to the saved selection, so off
    // until turned on in Settings — the three TUNs stay on.
    expect(isNetworkEnabled(saved, 'Ethernet 6')).toBe(false)
    expect(
      enabledNetworkIds(saved, ['singbox_tun', 'singbox_tun2', 'singbox_tun3', 'Ethernet 6'])
    ).toEqual(['singbox_tun', 'singbox_tun2', 'singbox_tun3'])
    // Turning it on in Settings records it explicitly, and it stays on.
    const turnedOn = withNetworkSelection(saved, ['Ethernet 6'], ['Ethernet 6'])
    expect(isNetworkEnabled(turnedOn, 'Ethernet 6')).toBe(true)
  })

  test('saving a selection keeps other preferences and can turn everything off', () => {
    const saved = withNetworkSelection(
      { a: { customName: 'Modem', speedLimit: 1024 }, b: { off: false } },
      ['a', 'b'],
      []
    )
    expect(saved.a).toEqual({ customName: 'Modem', speedLimit: 1024, off: true })
    expect(enabledNetworkIds(saved, ['a', 'b'])).toEqual([])
  })
})
