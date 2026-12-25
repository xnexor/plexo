import { expect, test } from '@playwright/test'
import { createServer } from 'node:http'
import {
  connect as netConnect,
  createServer as createTcpServer,
  type AddressInfo,
  type Socket
} from 'node:net'
import { PromisedNetSockets } from 'telegram/extensions'
import { DEFAULT_PROXY, needsEnabledNetwork } from '../src/shared/proxy'
import type { ProxyConfig } from '../src/shared/types'
import { createProxyConnection } from '../src/main/network/proxyTunnel'
import { StreamConnection } from '../src/main/network/routes'

// an earlier build: the one proxy route. A mock SOCKS5 server (no auth, IPv4 targets)
// stands in for a local proxy; everything must reach its target
// through it, with no network interface involved at all.

async function socksProxy(): Promise<{
  port: number
  targets: string[]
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
      if (stage === 2) return // piping by then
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
    port: (proxy.address() as AddressInfo).port,
    targets,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy()
        proxy.close(() => resolve())
      })
  }
}

async function echoServer(): Promise<{ port: number; close: () => Promise<void> }> {
  const sockets = new Set<Socket>()
  const server = createTcpServer((socket: Socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.pipe(socket)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    port: (server.address() as AddressInfo).port,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy()
        server.close(() => resolve())
      })
  }
}

const socksAt = (port: number): ProxyConfig => ({
  enabled: true,
  type: 'socks5',
  host: '127.0.0.1',
  port
})

test.describe('the one proxy route @smoke', () => {
  test('defaults to a local SOCKS5 endpoint, disabled', () => {
    expect(DEFAULT_PROXY).toEqual({
      enabled: false,
      type: 'socks5',
      host: '127.0.0.1',
      port: 1080
    })
  })

  test('only torrents and direct mode need a network left on (an earlier build)', () => {
    const on = { enabled: true }
    const off = { enabled: false }
    for (const kind of ['telegram', 'http', 'nzb'] as const) {
      expect(needsEnabledNetwork(kind, on)).toBe(false)
      expect(needsEnabledNetwork(kind, off)).toBe(true)
      expect(needsEnabledNetwork(kind, undefined)).toBe(true)
    }
    expect(needsEnabledNetwork('torrent', on)).toBe(true)
    expect(needsEnabledNetwork('torrent', off)).toBe(true)
  })

  test('a raw socket tunnels through SOCKS5 (the Telegram sender shape)', async () => {
    const proxy = await socksProxy()
    const echo = await echoServer()
    try {
      const socket = (await createProxyConnection(
        undefined,
        '127.0.0.1',
        echo.port,
        false,
        socksAt(proxy.port),
        undefined,
        AbortSignal.timeout(5_000)
      )) as Socket
      const answer = new Promise<string>((resolve) =>
        socket.once('data', (data: Buffer) => resolve(data.toString()))
      )
      socket.write('ping')
      expect(await answer).toBe('ping')
      socket.destroy()
      expect(proxy.targets).toEqual([`127.0.0.1:${echo.port}`])
    } finally {
      await proxy.close()
      await echo.close()
    }
  })

  test('GramJS’s own socket speaks SOCKS5 with the proxy we pass it', async () => {
    const proxy = await socksProxy()
    const echo = await echoServer()
    try {
      // Exactly what TelegramService hands GramJS for the main client and senders.
      const socket = new PromisedNetSockets({
        ip: '127.0.0.1',
        port: proxy.port,
        socksType: 5,
        timeout: 15
      } as never)
      await socket.connect(echo.port, '127.0.0.1')
      socket.write(Buffer.from('hello telegram'))
      const answer = await socket.readExactly('hello telegram'.length)
      expect(answer.toString()).toBe('hello telegram')
      await socket.close()
      expect(proxy.targets).toEqual([`127.0.0.1:${echo.port}`])
    } finally {
      await proxy.close()
      await echo.close()
    }
  })

  test('an HTTP download connection needs no interface when the proxy is on', async () => {
    const proxy = await socksProxy()
    const origin = createServer((_req, res) => res.end('through the proxy'))
    await new Promise<void>((resolve) => origin.listen(0, '127.0.0.1', resolve))
    const originPort = (origin.address() as AddressInfo).port
    // No interface at all: the TUN card is gone, as with TUN off.
    const connection = new StreamConnection(() => undefined, {
      timeoutMs: 5_000,
      proxy: () => socksAt(proxy.port)
    })
    try {
      const { res } = await connection.request(
        new URL(`http://127.0.0.1:${originPort}/file`),
        {},
        AbortSignal.timeout(5_000)
      )
      let text = ''
      for await (const chunk of res) text += chunk
      expect(text).toBe('through the proxy')
      expect(proxy.targets).toEqual([`127.0.0.1:${originPort}`])
    } finally {
      connection.close()
      await proxy.close()
      await new Promise<void>((resolve) => origin.close(() => resolve()))
    }
  })

  test('an unreachable proxy says so, instead of stalling silently', async () => {
    const closed = createTcpServer()
    await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve))
    const deadPort = (closed.address() as AddressInfo).port
    await new Promise<void>((resolve) => closed.close(() => resolve()))
    const connection = new StreamConnection(() => undefined, {
      timeoutMs: 5_000,
      proxy: () => socksAt(deadPort)
    })
    try {
      await expect(
        connection.request(new URL('http://127.0.0.1:9/file'), {}, AbortSignal.timeout(5_000))
      ).rejects.toThrow(/Proxy socks5:\/\/127\.0\.0\.1:\d+ unreachable — is the proxy running\?/)
    } finally {
      connection.close()
    }
  })
})
