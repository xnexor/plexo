import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  BLOCK,
  expect,
  interfacesEnv,
  LAN_ADDRESS,
  NETWORKS,
  test,
  type FinchFetchApp
} from './fixtures'
import type { LoggedRequest } from './origin'
import type { DownloadState } from '../src/shared/types'

// O. Networks that come, go, and are switched on and off while a download runs.

/** What the computer's networks are now, as the app will see them at its next look. */
const setNetworks = (finchfetch: FinchFetchApp, networks: Record<string, string>): Promise<void> =>
  finchfetch.evaluateMain((_electron, value) => {
    process.env['FINCHFETCH_E2E_INTERFACES'] = value
  }, interfacesEnv(networks))

const overB = (request: Pick<LoggedRequest, 'from'>): boolean => request.from !== '127.0.0.1'
const network = (state: DownloadState, id: string): DownloadState['networks'][number] | undefined =>
  state.networks.find((entry) => entry.id === id)
const streamsOn = (state: DownloadState, id: string): number =>
  state.kind === 'http' ? state.streams.filter((stream) => stream.interfaceId === id).length : 0
const settle = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

test('a network whose id changes keeps what was saved under its device name @smoke', async ({
  finchfetch
}) => {
  const proxy = { enabled: true, type: 'socks5', host: '127.0.0.1', port: 1080 } as const
  await finchfetch.api.updateSettings({
    networkPreferences: { enxdongle: { customName: 'Office dongle', proxy } }
  })
  await finchfetch.relaunch({
    FINCHFETCH_E2E_INTERFACES: `${interfacesEnv(NETWORKS)},usb:ABC=${LAN_ADDRESS}===enxdongle`
  })

  const savedPath = join(finchfetch.dirs.userData, 'app-settings.json')
  await expect
    .poll(async () => JSON.parse(await readFile(savedPath, 'utf8')).networkPreferences)
    .toEqual({ 'usb:ABC': { customName: 'Office dongle', proxy } })
  await finchfetch.page
    .getByRole('button', { name: /network/ })
    .first()
    .click()
  await expect(finchfetch.page.getByText('Office dongle')).toBeVisible()
})

test('the only network drops for a while: the download waits, then picks up where it was @smoke', async ({
  finchfetch,
  serve
}) => {
  const origin = await serve({ size: 64 * BLOCK, bytesPerSecond: 256 * 1024 })
  await finchfetch.start(origin.url(), origin.sha256)
  await finchfetch.waitUntil((state) => state.bytesDownloaded > 0)

  await setNetworks(finchfetch, {})
  await finchfetch.waitUntil((state) => network(state, 'a')?.status === 'offline')
  const gone = (await finchfetch.currentHttp())!
  // Far longer than a stream's retries used to last before the download failed and its
  // progress was thrown away (five of them, 20 ms apart and doubling, in these tests).
  await settle(1500)
  const waited = (await finchfetch.currentHttp())!
  expect(waited.status).toBe('downloading')
  expect(waited.streams).toHaveLength(0)
  expect(waited.bytesDownloaded, 'nothing it had was lost').toBe(gone.bytesDownloaded)

  await setNetworks(finchfetch, { a: NETWORKS['a'] })
  await finchfetch.waitForHttpStatus('completed')
})

test.describe('two networks @smoke', () => {
  test.skip(!LAN_ADDRESS, 'needs a LAN address to act as the second network')

  test('a network that drops out and comes back is used again', async ({ finchfetch, serve }) => {
    const origin = await serve({ size: 128 * BLOCK, bytesPerSecond: 256 * 1024 })
    await finchfetch.start(origin.url(), origin.sha256, { networks: ['a', 'b'], connections: 2 })
    await finchfetch.waitUntil((state) => (network(state, 'b')?.bytesDownloaded ?? 0) > 0)

    await setNetworks(finchfetch, { a: NETWORKS['a'] })
    const gone = await finchfetch.waitUntil(
      (state) => network(state, 'b')?.status === 'offline' && streamsOn(state, 'b') === 0
    )
    expect(network(gone, 'b')?.enabled, 'still the user’s pick').toBe(true)
    const goneAt = origin.log.length

    await setNetworks(finchfetch, NETWORKS)
    await finchfetch.waitForHttpStatus('completed')
    expect(origin.log.slice(goneAt).some(overB), 'b carried more once it was back').toBe(true)
  })

  test('a network that turns up mid-download is listed off; it carries traffic only while switched on', async ({
    finchfetch,
    serve
  }) => {
    await setNetworks(finchfetch, { a: NETWORKS['a'] })
    const origin = await serve({ size: 128 * BLOCK, bytesPerSecond: 256 * 1024 })
    const id = await finchfetch.start(origin.url(), origin.sha256, { connections: 2 })
    await finchfetch.waitUntil((state) => state.bytesDownloaded > 0)
    expect(network((await finchfetch.currentHttp())!, 'b')).toBeUndefined()

    await setNetworks(finchfetch, NETWORKS)
    const listed = await finchfetch.waitUntil((state) => network(state, 'b') !== undefined)
    expect(network(listed, 'b')).toMatchObject({ enabled: false, status: 'off' })
    await settle(500)
    expect(origin.chunkRequests().some(overB), 'not used until switched on').toBe(false)

    await finchfetch.api.setDownloadNetwork(id, 'b', true)
    await finchfetch.waitUntil((state) => (network(state, 'b')?.bytesDownloaded ?? 0) > 0)

    await finchfetch.api.setDownloadNetwork(id, 'b', false)
    const off = await finchfetch.waitUntil((state) => streamsOn(state, 'b') === 0)
    expect(network(off, 'b')).toMatchObject({ enabled: false, status: 'off' })
    expect(network(off, 'b')!.bytesDownloaded, 'what it delivered stays its own').toBeGreaterThan(0)
    const offAt = origin.log.length

    await settle(500)
    expect(origin.log.slice(offAt).some(overB), 'nothing over b while it is off').toBe(false)

    // Switching off the last network in use pauses the download; switching it back on resumes it.
    await finchfetch.api.setDownloadNetwork(id, 'a', false)
    const paused = await finchfetch.waitUntil((state) => state.status === 'paused')
    expect(network(paused, 'a')?.enabled).toBe(false)
    const pausedAt = origin.log.length
    await settle(500)
    expect(origin.log.length, 'nothing requested while every network is off').toBe(pausedAt)

    await finchfetch.api.setDownloadNetwork(id, 'a', true)
    await finchfetch.waitUntil(
      (state) => state.status === 'downloading' && streamsOn(state, 'a') > 0
    )

    // Resumed with none on, it switches back on the one switched off last.
    await finchfetch.api.setDownloadNetwork(id, 'a', false)
    await finchfetch.waitUntil((state) => state.status === 'paused')
    await finchfetch.api.resumeDownload(id)
    const resumed = await finchfetch.waitUntil((state) => state.status === 'downloading')
    expect(network(resumed, 'a')?.enabled).toBe(true)
  })

  test('switching the last network off and on quickly ends up where it was left', async ({
    finchfetch,
    serve
  }) => {
    const origin = await serve({ size: 128 * BLOCK, bytesPerSecond: 256 * 1024 })
    const id = await finchfetch.start(origin.url(), origin.sha256, { connections: 2 })
    await finchfetch.waitUntil((state) => state.bytesDownloaded > 0)

    // Back on before the pause has wound down: it resumes.
    const off = finchfetch.api.setDownloadNetwork(id, 'a', false)
    await finchfetch.api.setDownloadNetwork(id, 'a', true)
    await off
    await finchfetch.waitUntil(
      (state) => state.status === 'downloading' && streamsOn(state, 'a') > 0
    )

    // Off, on and off again before the resume has got going: it stays paused.
    await finchfetch.api.setDownloadNetwork(id, 'a', false)
    await finchfetch.waitUntil((state) => state.status === 'paused')
    await finchfetch.api.setDownloadNetwork(id, 'a', true)
    await finchfetch.api.setDownloadNetwork(id, 'a', false)
    await settle(1000)
    const left = (await finchfetch.currentHttp())!
    expect(left.status).toBe('paused')
    expect(network(left, 'a')?.enabled).toBe(false)

    // …and switching it on once more still resumes it.
    await finchfetch.api.setDownloadNetwork(id, 'a', true)
    await finchfetch.waitForHttpStatus('completed')
  })

  test('resumed with none on, it picks a network that is still there', async ({
    finchfetch,
    serve
  }) => {
    const origin = await serve({ size: 128 * BLOCK, bytesPerSecond: 256 * 1024 })
    const id = await finchfetch.start(origin.url(), origin.sha256, {
      networks: ['a', 'b'],
      connections: 2
    })
    await finchfetch.waitUntil((state) => state.bytesDownloaded > 0)

    await finchfetch.api.setDownloadNetwork(id, 'a', false)
    await finchfetch.api.setDownloadNetwork(id, 'b', false)
    await finchfetch.waitUntil((state) => state.status === 'paused')
    // b, the one switched off last, is unplugged while paused.
    await setNetworks(finchfetch, { a: NETWORKS['a'] })

    await finchfetch.api.resumeDownload(id)
    const resumed = await finchfetch.waitUntil((state) => state.status === 'downloading')
    expect(network(resumed, 'a')?.enabled).toBe(true)
    expect(network(resumed, 'b')?.enabled).toBe(false)
    await finchfetch.waitForHttpStatus('completed')
  })
})

test.describe('a network that can’t reach the server @smoke', () => {
  test.use({ appEnv: { FINCHFETCH_E2E_SILENT_MS: '500' } })

  test('keeps one stream trying, and gets its streams back once it is through', async ({
    finchfetch,
    serve
  }) => {
    test.skip(!LAN_ADDRESS, 'needs a LAN address to act as the second network')
    const origin = await serve({ size: 128 * BLOCK, bytesPerSecond: 256 * 1024 })
    let blocked = true
    // Every connection over b drops before a byte of the file: connected, but not getting through.
    origin.setRule((request) =>
      blocked && overB(request) && request.range && request.range.end !== 0 ? { cutAfter: 0 } : 'ok'
    )
    await finchfetch.start(origin.url(), origin.sha256, { networks: ['a', 'b'], connections: 2 })

    const cut = await finchfetch.waitUntil(
      (state) => network(state, 'b')?.status === 'unreachable' && streamsOn(state, 'b') === 1
    )
    expect(network(cut, 'b')?.enabled).toBe(true)
    expect(cut.status, 'the download carries on over a').toBe('downloading')

    blocked = false
    await finchfetch.waitUntil(
      (state) => network(state, 'b')?.status === 'on' && streamsOn(state, 'b') === 2
    )
    await finchfetch.waitForHttpStatus('completed')
    expect(network((await finchfetch.currentHttp())!, 'b')!.bytesDownloaded).toBeGreaterThan(0)
  })
})

test.describe('a network that changes address', () => {
  // Far longer than the test waits: a stream only retries in time if it is woken.
  test.use({ appEnv: { FINCHFETCH_E2E_RETRY_BASE_MS: '10000' } })

  test('gets its streams going again at once, not when their backoff runs out @smoke', async ({
    finchfetch,
    serve
  }) => {
    test.skip(!LAN_ADDRESS, 'needs a LAN address to act as the second network')
    const origin = await serve({ size: 192 * BLOCK, bytesPerSecond: 256 * 1024 })
    // Every connection over b's first address drops before a byte of the file.
    origin.setRule((request) =>
      overB(request) && request.range && request.range.end !== 0 ? { cutAfter: 0 } : 'ok'
    )
    await finchfetch.start(origin.url(), origin.sha256, { networks: ['a', 'b'], connections: 2 })
    await finchfetch.waitUntil(
      (state) =>
        state.kind === 'http' &&
        state.streams.some((stream) => stream.interfaceId === 'b' && stream.status === 'retrying')
    )

    // A new DHCP lease, say: b is now reached at another address, which gets through.
    await setNetworks(finchfetch, { a: NETWORKS['a'], b: '127.0.0.1' })
    const changedAt = Date.now()
    await finchfetch.waitUntil((state) => (network(state, 'b')?.bytesDownloaded ?? 0) > 0, 5000)
    expect(Date.now() - changedAt, 'well before a backoff of 8 s or more').toBeLessThan(5000)
  })
})

test.describe('the computer wakes from sleep', () => {
  // Nothing else would notice the dead connection for a long while.
  test.use({ appEnv: { FINCHFETCH_E2E_STALL_MS: '60000', FINCHFETCH_E2E_SILENT_MS: '60000' } })

  test('a connection that died in its sleep is replaced at once @smoke', async ({
    finchfetch,
    serve
  }) => {
    const origin = await serve({ size: 16 * BLOCK })
    let stalled = 0
    // One block's answer stops after its headers, as a connection does across a sleep.
    origin.setRule(({ range }) =>
      range?.start === 3 * BLOCK && stalled++ === 0 ? 'stallBody' : 'ok'
    )
    await finchfetch.start(origin.url(), origin.sha256, { connections: 2 })
    await finchfetch.waitUntil((state) => state.bytesDownloaded >= 15 * BLOCK)
    expect((await finchfetch.currentHttp())!.status).toBe('downloading')

    await finchfetch.evaluateMain((electron) => {
      electron.powerMonitor.emit('resume')
    }, null)
    await finchfetch.waitForHttpStatus('completed', 5000)
    expect(stalled, 'the block was asked for again').toBeGreaterThan(1)
  })
})
