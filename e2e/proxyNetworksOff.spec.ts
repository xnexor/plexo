import {
  connect as netConnect,
  createServer as createTcpServer,
  type AddressInfo,
  type Socket
} from 'node:net'
import { BLOCK, expect, test, type FinchFetchApp } from './fixtures'

// an earlier build: with the global proxy on, every network may be off in Settings and
// Telegram/HTTP downloads still start through the proxy (the live bug: the
// Telegram dialog disabled its Download button, "All networks are off", until
// Ethernet 5 was switched back on as a workaround). With the proxy off, and for
// torrents always, a network still has to be on.

test.use({
  appEnv: {
    FINCHFETCH_E2E_TELEGRAM_FAKE: '1',
    // 500ms a chunk: a 3 MiB file takes ~3s, leaving a window to switch networks off mid-flight.
    FINCHFETCH_E2E_TELEGRAM_DELAY_MS: '500'
  }
})

/** A SOCKS5 proxy without auth, IPv4 targets only, noting each target. */
async function socksProxy(): Promise<{
  targets: string[]
  port: number
  close: () => Promise<void>
}> {
  const targets: string[] = []
  const sockets = new Set<Socket>()
  const proxy = createTcpServer((client) => {
    sockets.add(client)
    client.on('close', () => sockets.delete(client))
    let stage = 0
    let buffer = Buffer.alloc(0)
    client.on('data', (chunk: Buffer) => {
      if (stage === 2) return
      buffer = Buffer.concat([buffer, chunk])
      if (stage === 0) {
        if (buffer.length < 2) return
        const methods = buffer[1]
        if (buffer.length < 2 + methods) return
        buffer = buffer.subarray(2 + methods)
        client.write(Buffer.from([0x05, 0x00]))
        stage = 1
      }
      if (stage === 1) {
        if (buffer.length < 10) return
        const host = [...buffer.subarray(4, 8)].join('.')
        const port = buffer.readUInt16BE(8)
        const rest = buffer.subarray(10)
        targets.push(`${host}:${port}`)
        stage = 2
        const target = netConnect(port, host, () => {
          sockets.add(target)
          target.on('close', () => sockets.delete(target))
          client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]))
          if (rest.length > 0) target.write(rest)
          target.pipe(client)
          client.pipe(target)
        })
        target.on('error', () => client.destroy())
        client.on('error', () => target.destroy())
      }
    })
  })
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve))
  return {
    targets,
    port: (proxy.address() as AddressInfo).port,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy()
        proxy.close(() => resolve())
      })
  }
}

/** Every present network off in Settings, as saved explicitly. */
async function allNetworksOff(finchfetch: FinchFetchApp): Promise<void> {
  const interfaces = await finchfetch.api.listInterfaces()
  expect(interfaces.length).toBeGreaterThan(0)
  await finchfetch.api.updateSettings({
    networkPreferences: Object.fromEntries(interfaces.map((iface) => [iface.id, { off: true }]))
  })
}

test.describe('proxy on, all networks off @smoke', () => {
  test('an HTTP download starts with no network selected, through the proxy', async ({
    finchfetch,
    serve
  }) => {
    const origin = await serve({ size: 4 * BLOCK })
    const { targets, port, close } = await socksProxy()
    try {
      await finchfetch.api.updateSettings({
        proxy: { enabled: true, type: 'socks5', host: '127.0.0.1', port }
      })
      await allNetworksOff(finchfetch)
      await finchfetch.start(origin.url(), origin.sha256, { networks: [] })
      const done = await finchfetch.waitForHttpStatus('completed', 30_000)
      expect(done.bytesDownloaded).toBe(4 * BLOCK)
      expect(targets.length).toBeGreaterThan(0)
      expect(new Set(targets).size).toBe(1)

      // Proxy off: the same start is refused again — direct needs a network on.
      await finchfetch.api.updateSettings({
        proxy: { enabled: false, type: 'socks5', host: '127.0.0.1', port }
      })
      await expect(finchfetch.start(origin.url(), origin.sha256, { networks: [] })).rejects.toThrow(
        /Select at least one network/
      )
    } finally {
      await close()
    }
  })

  test('a torrent still needs a network on, proxy or not', async ({ finchfetch }) => {
    const { port, close } = await socksProxy()
    try {
      await finchfetch.api.updateSettings({
        proxy: { enabled: true, type: 'socks5', host: '127.0.0.1', port }
      })
      await allNetworksOff(finchfetch)
      await expect(
        finchfetch.api.startDownload({
          kind: 'torrent',
          infoHash: '0'.repeat(40),
          url: `magnet:?xt=urn:btih:${'0'.repeat(40)}`,
          destinationDir: finchfetch.dirs.dest,
          suggestedFileName: 'nothing',
          totalBytes: 0,
          supportsRanges: true,
          interfaceIds: [],
          etag: null,
          lastModified: null
        })
      ).rejects.toThrow(/Select at least one network/)
    } finally {
      await close()
    }
  })

  test('switching every network off mid-download pauses only direct mode', async ({
    finchfetch
  }) => {
    const { port, close } = await socksProxy()
    const startClip = async (messageId: number, fileName: string): Promise<string> =>
      finchfetch.api.startDownload({
        kind: 'telegram',
        messageId,
        mediaType: 'video',
        url: `telegram://saved-messages/${messageId}`,
        destinationDir: finchfetch.dirs.dest,
        suggestedFileName: fileName,
        totalBytes: 3 * 1024 * 1024,
        supportsRanges: true,
        interfaceIds: (await finchfetch.api.listInterfaces()).map((iface) => iface.id),
        etag: null,
        lastModified: null
      })
    try {
      // Proxy on: all off in Settings, the running download keeps going.
      await finchfetch.api.updateSettings({
        proxy: { enabled: true, type: 'socks5', host: '127.0.0.1', port }
      })
      const proxied = await startClip(1, 'clip.mp4')
      await finchfetch.waitUntil((state) => state.id === proxied && state.status === 'downloading')
      await allNetworksOff(finchfetch)
      const done = await finchfetch.waitUntil(
        (state) => state.id === proxied && state.status === 'completed',
        30_000
      )
      expect(done.status).toBe('completed')

      // Proxy off: the same switch pauses it, as before.
      const interfaces = await finchfetch.api.listInterfaces()
      await finchfetch.api.updateSettings({
        proxy: { enabled: false, type: 'socks5', host: '127.0.0.1', port },
        networkPreferences: Object.fromEntries(
          interfaces.map((iface) => [iface.id, { off: false }])
        )
      })
      const direct = await startClip(3, 'flaky.zip')
      await finchfetch.waitUntil((state) => state.id === direct && state.status === 'downloading')
      await allNetworksOff(finchfetch)
      const paused = await finchfetch.waitUntil(
        (state) => state.id === direct && state.status === 'paused',
        30_000
      )
      expect(paused.status).toBe('paused')
    } finally {
      await close()
    }
  })

  test('the Telegram dialog downloads with every network off, and only then', async ({
    finchfetch
  }) => {
    const { port, close } = await socksProxy()
    try {
      await finchfetch.api.updateSettings({
        destinationDir: finchfetch.dirs.dest,
        proxy: { enabled: true, type: 'socks5', host: '127.0.0.1', port }
      })
      await allNetworksOff(finchfetch)
      await finchfetch.relaunch()

      const openSavedMessages = async (): Promise<void> => {
        await finchfetch.page.getByRole('button', { name: 'Telegram' }).first().click()
        if (await finchfetch.page.locator('#tg-api-id').isVisible()) {
          await finchfetch.page.locator('#tg-api-id').fill('12345')
          await finchfetch.page.locator('#tg-api-hash').fill('fake-hash')
          await finchfetch.page.locator('#tg-phone').fill('+1 555 010 1234')
          await finchfetch.page.getByRole('button', { name: 'Send code' }).click()
        }
        await finchfetch.page.getByRole('group', { name: 'Saved Messages media' }).waitFor()
      }
      await openSavedMessages()
      await finchfetch.page.getByText('clip.mp4').click()
      const download = finchfetch.page.getByRole('button', { name: /Download 1/ })
      await expect(download).toBeEnabled()
      await expect(finchfetch.page.getByText(/All networks are off/)).toHaveCount(0)
      await download.click()
      await expect
        .poll(
          async () =>
            (await finchfetch.all()).filter((state) => state.status === 'completed').length,
          { timeout: 30_000 }
        )
        .toBe(1)

      // Proxy off, networks still all off: the dialog blocks again, saying why.
      await finchfetch.api.updateSettings({
        proxy: { enabled: false, type: 'socks5', host: '127.0.0.1', port }
      })
      await finchfetch.relaunch()
      await openSavedMessages()
      await finchfetch.page.getByText('flaky.zip').click()
      await expect(finchfetch.page.getByText(/All networks are off/)).toBeVisible()
      await expect(finchfetch.page.getByRole('button', { name: /Download 1/ })).toBeDisabled()
    } finally {
      await close()
    }
  })
})
