import { expect, test } from '@playwright/test'
import {
  applyNetworkSelection,
  enabledNetworkIds,
  hasSavedNetworkSelection,
  isNetworkEnabled,
  isNetworkExplicitlyEnabled,
  networkSelectionChanged,
  withNetworkSelection
} from '../src/shared/networkPreferences'
import type { TelegramDownloadNetwork } from '../src/shared/types'

test.describe('network selection @smoke', () => {
  test('a fresh install has every network on', () => {
    expect(hasSavedNetworkSelection({})).toBe(false)
    expect(isNetworkEnabled({}, 'singbox_tun')).toBe(true)
    expect(enabledNetworkIds({}, ['a', 'b'])).toEqual(['a', 'b'])
    // But a network turning up mid-download joins only if explicitly left on.
    expect(isNetworkExplicitlyEnabled({}, 'b')).toBe(false)
    expect(isNetworkExplicitlyEnabled({ b: { off: false } }, 'b')).toBe(true)
    expect(isNetworkExplicitlyEnabled({ b: { off: true } }, 'b')).toBe(false)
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

test.describe('applying Settings to existing downloads @smoke', () => {
  const network = (id: string, enabled: boolean, bytesDownloaded = 0): TelegramDownloadNetwork => ({
    transfer: 'telegram',
    id,
    label: id,
    kind: 'ethernet',
    enabled,
    status: enabled ? 'on' : 'off',
    bytesDownloaded,
    speedBytesPerSec: enabled ? 1024 : 0,
    retries: 0
  })

  test('switching Ethernet 6 off in Settings turns it off for an existing download', () => {
    // A paused download from before, still showing Ethernet 6 On, with orange chunks
    // already delivered through it.
    const networks = [network('singbox_tun', true, 100), network('Ethernet 6', true, 5)]
    const saved = withNetworkSelection({}, ['singbox_tun', 'Ethernet 6'], ['singbox_tun'])
    expect(networkSelectionChanged({}, saved)).toBe(true)
    expect(applyNetworkSelection(networks, saved)).toBe(true)
    const ethernet6 = networks.find((entry) => entry.id === 'Ethernet 6')!
    expect(ethernet6.enabled).toBe(false)
    expect(ethernet6.status).toBe('off')
    expect(ethernet6.speedBytesPerSec).toBe(0)
    // Chunk history is kept: what it already delivered stays credited to it.
    expect(ethernet6.bytesDownloaded).toBe(5)
    expect(networks[0].enabled).toBe(true)
    // Applying the same selection again changes nothing.
    expect(applyNetworkSelection(networks, saved)).toBe(false)
  })

  test('switching a network back on in Settings makes it available again', () => {
    const networks = [network('singbox_tun', true), network('Ethernet 6', false, 5)]
    const saved = withNetworkSelection(
      { 'Ethernet 6': { off: true }, singbox_tun: { off: false } },
      ['singbox_tun', 'Ethernet 6'],
      ['singbox_tun', 'Ethernet 6']
    )
    expect(applyNetworkSelection(networks, saved)).toBe(true)
    expect(networks.find((entry) => entry.id === 'Ethernet 6')!.enabled).toBe(true)
    expect(networks.find((entry) => entry.id === 'Ethernet 6')!.bytesDownloaded).toBe(5)
  })

  test('an unrelated preference change is not a selection change', () => {
    const before = { a: { off: false }, b: { off: true } }
    const after = { a: { off: false, speedLimit: 1024 }, b: { off: true } }
    expect(networkSelectionChanged(before, after)).toBe(false)
  })
})
