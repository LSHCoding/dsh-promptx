// 小程序一侧的 socket 服务端，用 Host 一侧真实的客户端（companion/client.ts）和手写的原始连接来连它。

import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createConnection, type Socket } from 'node:net'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { HostServer, type HostServerOptions } from '../../../src/app/main/host-server.ts'
import { connectCompanion, type CompanionConnection, type ConnectOptions } from '../../../src/companion/client.ts'
import { hostProof, randomSecret } from '../../../src/local/auth.ts'
import { readDiscovery, readToken, runFiles } from '../../../src/local/discovery.ts'
import { encodeFrame } from '../../../src/shared/ndjson.ts'
import { AGENT_METHODS, HOST_REQUEST_METHODS, MAX_PENDING_WRITE_BYTES, PRE_AUTH_MAX_FRAME_BYTES, PROTOCOL_VERSION } from '../../../src/shared/protocol.ts'
import type { CompanionStatus, HostState } from '../../../src/shared/types.ts'
import { shortTempParent, waitFor } from '../../companion/helpers.ts'
import { DEFAULT_APP_CONFIG } from '../../fixtures/app-config.ts'
import { MemoryLogger, trapProcessErrors } from './helpers.ts'

trapProcessErrors()

const STATUS: CompanionStatus = { shortcut: null, tray: true, visible: false, locale: 'en', rendererError: null }
const SILENT = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }

let root = ''
let logger = new MemoryLogger()
/** 服务端各回调的记录。 */
let seen: string[] = []
const servers: HostServer[] = []
const connections: CompanionConnection[] = []
const sockets: Socket[] = []

beforeEach(() => {
  root = mkdtempSync(join(shortTempParent(), 'px-'))
  logger = new MemoryLogger()
  seen = []
})

afterEach(async () => {
  for (const connection of connections.splice(0)) connection.close()
  for (const socket of sockets.splice(0)) socket.destroy()
  await Promise.all(servers.splice(0).map(server => server.stop(null)))
  rmSync(root, { recursive: true, force: true })
})

async function serve(overrides: Partial<HostServerOptions> = {}): Promise<HostServer> {
  const server = new HostServer({
    root,
    build: { version: '0.1.10', build: 'aaaaaaaaaaaa' },
    appDir: '/app/0.1.10-aaaaaaaaaaaa',
    electron: '44.10.2',
    logger,
    getSettings: () => ({ config: DEFAULT_APP_CONFIG, effectiveLibraryDir: '/library' }),
    handlers: {
      'shutdown': ({ reason }) => {
        seen.push(`shutdown ${reason}`)
        return {}
      },
      'library.hasTitle': ({ title }) => ({ exists: title === 'taken' }),
      'settings.update': () => ({ ok: true }),
      'e2e.run': () => ({ ok: true, data: {} }),
    },
    onDshChange: (dsh) => {
      seen.push(dsh === null ? 'dsh none' : `dsh ${dsh.id} ${dsh.profile}`)
    },
    onHostState: (state) => {
      seen.push(`state ${state.theme}`)
    },
    onWindowCommand: ({ command }) => {
      seen.push(`command ${command}`)
    },
    onOptimizeEvent: (event) => {
      seen.push(`event ${event.type}`)
    },
    ...overrides,
  })
  servers.push(server)
  await server.start()
  return server
}

async function connect(overrides: Partial<ConnectOptions> = {}): Promise<CompanionConnection> {
  const connection = await connectCompanion({
    endpoint: readDiscovery(root)!.endpoint,
    token: readToken(root)!,
    hostVersion: '0.1.10',
    profile: 'web',
    attach: () => {},
    logger: SILENT,
    timeoutMs: 2_000,
    ...overrides,
  })
  connections.push(connection)
  return connection
}

/** 不认证的原始连接。 */
function raw(): { socket: Socket; received: () => string; closed: Promise<void> } {
  const socket = createConnection(readDiscovery(root)!.endpoint)
  sockets.push(socket)
  let received = ''
  socket.on('error', () => {})
  socket.on('data', (chunk) => {
    received += chunk.toString('utf8')
  })
  const closed = new Promise<void>((resolve) => {
    socket.on('close', () => {
      resolve()
    })
  })
  return { socket, received: () => received, closed }
}

/** 报别的协议版本的 Host：客户端总是报当前版本，这里手写认证。返回收到的帧。 */
async function connectWithProtocol(protocol: number): Promise<{ socket: Socket; frames: () => Array<Record<string, unknown>> }> {
  const { socket, received } = raw()
  const frames = (): Array<Record<string, unknown>> => received().split('\n').filter(line => line !== '').map(line => JSON.parse(line) as Record<string, unknown>)
  const hostNonce = randomSecret()
  socket.write(encodeFrame({ jsonrpc: '2.0', id: 1, method: 'hello', params: { protocol, hostVersion: '0.2.0', profile: 'new', hostNonce } }))
  await waitFor(() => frames().length === 1, 'hello reply')
  const { appNonce } = frames()[0]!.result as { appNonce: string }
  socket.write(encodeFrame({ jsonrpc: '2.0', id: 2, method: 'auth', params: { hostProof: hostProof(readToken(root)!, hostNonce, appNonce) } }))
  await waitFor(() => frames().length === 2, 'auth reply')
  return { socket, frames }
}

function hostState(theme: HostState['theme']): HostState {
  return { locale: 'zh', theme, skillDirs: ['/skills'], agentsHome: null }
}

describe('files', () => {
  it('publishes a private endpoint, token and discovery file, and removes them on stop', async () => {
    const server = await serve()
    const files = runFiles(root)
    const discovery = readDiscovery(root)!
    expect(discovery.pid).toBe(process.pid)
    if (process.platform !== 'win32') {
      expect(statSync(files.dir).mode & 0o777).toBe(0o700)
      for (const file of [files.token, files.discovery, discovery.endpoint]) expect(statSync(file).mode & 0o777, file).toBe(0o600)
    }
    await server.stop('user-quit')
    expect(readdirSync(files.dir)).toEqual([])
  })

  it('clears what a crashed companion left behind and uses a new token', async () => {
    const files = runFiles(root)
    mkdirSync(files.dir)
    chmodSync(files.dir, 0o755)
    writeFileSync(files.token, 'b'.repeat(64))
    writeFileSync(files.discovery, 'half a file')
    writeFileSync(join(files.dir, `s-${'0'.repeat(32)}.sock`), '')
    await serve()
    expect(readToken(root)).not.toBe('b'.repeat(64))
    expect(readdirSync(files.dir).filter(name => name.includes('0'.repeat(32)))).toEqual([])
  })

  it('leaves the files alone when another companion has taken over', async () => {
    const server = await serve()
    const files = runFiles(root)
    const other = JSON.stringify({ version: 1, pid: 4242, endpoint: join(files.dir, `s-${'1'.repeat(32)}.sock`) })
    writeFileSync(files.discovery, other)
    await server.stop('shutdown')
    expect(existsSync(files.token)).toBe(true)
    if (process.platform !== 'win32') expect(readFileSync(files.discovery, 'utf8')).toBe(other)
  })

  it.runIf(process.platform !== 'win32')('falls back to a private temporary directory when the path is too long', async () => {
    const top = root
    root = join(top, 'a-rather-long-directory-name-for-a-data-directory', 'promptx')
    mkdirSync(root, { recursive: true })
    const server = await serve()
    const { endpoint } = readDiscovery(root)!
    expect(endpoint.startsWith(root)).toBe(false)
    expect(statSync(dirname(endpoint)).mode & 0o777).toBe(0o700)
    await connect()
    await server.stop('user-quit')
    expect(existsSync(dirname(endpoint))).toBe(false)
    root = top
  })
})

describe('authentication', () => {
  it('authenticates both ways and reports the companion', async () => {
    const server = await serve()
    const { app, protocol, peer } = await connect()
    expect(protocol).toBe(PROTOCOL_VERSION)
    expect(app).toEqual({
      pid: process.pid,
      appVersion: '0.1.10',
      build: 'aaaaaaaaaaaa',
      electron: '44.10.2',
      appDir: '/app/0.1.10-aaaaaaaaaaaa',
      settings: { config: DEFAULT_APP_CONFIG, effectiveLibraryDir: '/library' },
    })
    expect(server.dsh).toEqual({ id: 1, profile: 'web' })
    await expect(peer.request('ping', {})).resolves.toEqual({})
    await expect(peer.request('library.hasTitle', { title: 'free' })).resolves.toEqual({ exists: false })
    await expect(peer.request('settings.update', { patch: { hideOnBlur: true } })).resolves.toEqual({ ok: true })
    expect(logger.dump()).not.toContain(readToken(root)!)
  })

  it('is refused by the client when the companion has another token', async () => {
    await serve()
    const attached: unknown[] = []
    await expect(connect({ token: 'c'.repeat(64), attach: peer => attached.push(peer) })).rejects.toMatchObject({ detail: 'the companion could not prove its identity' })
    expect(attached).toEqual([])
    expect(seen).toEqual([])
  })

  it('refuses a Host with a wrong proof', async () => {
    const server = await serve()
    const { socket, received, closed } = raw()
    socket.write(encodeFrame({ jsonrpc: '2.0', id: 1, method: 'hello', params: { protocol: PROTOCOL_VERSION, hostVersion: '1', profile: 'x', hostNonce: randomSecret() } }))
    await waitFor(() => received().includes('appProof'), 'hello reply')
    // 把小程序自己的证明原样发回去也不行。
    const { appProof } = (JSON.parse(received()) as { result: { appProof: string } }).result
    socket.write(encodeFrame({ jsonrpc: '2.0', id: 2, method: 'auth', params: { hostProof: appProof } }))
    await closed
    expect(received().trim().split('\n')).toHaveLength(1)
    expect(server.dsh).toBeNull()
    expect(logger.find('host-server.refused')?.fields).toEqual({ why: 'wrong-proof' })
  })

  it.each([
    ['a request before authentication', encodeFrame({ jsonrpc: '2.0', id: 1, method: 'shutdown', params: { reason: 'update' } })],
    ['auth without hello', encodeFrame({ jsonrpc: '2.0', id: 1, method: 'auth', params: { hostProof: 'a'.repeat(64) } })],
    ['an invalid hello', encodeFrame({ jsonrpc: '2.0', id: 1, method: 'hello', params: { protocol: PROTOCOL_VERSION } })],
    ['something that is not a frame', 'GET / HTTP/1.1\n'],
    ['an oversized frame', `"${'x'.repeat(PRE_AUTH_MAX_FRAME_BYTES)}"\n`],
  ])('disconnects on %s', async (_name, data) => {
    await serve()
    const { socket, received, closed } = raw()
    socket.write(data)
    await closed
    expect(received()).toBe('')
    expect(seen).toEqual([])
  })

  it('disconnects a connection that does not authenticate in time, and accepts at most eight of them', async () => {
    await serve({ authTimeoutMs: 300 })
    const idle = Array.from({ length: 8 }, raw)
    await Promise.all(idle.map(({ socket }) => new Promise(resolve => socket.once('connect', resolve))))
    await expect(connect()).rejects.toMatchObject({ code: 'promptx/channel/closed' })
    await Promise.all(idle.map(({ closed }) => closed))
    await connect()
  })

  it('lets a Host with another protocol version only ping and shut down, and does not count it as dsh', async () => {
    const server = await serve()
    server.broadcast('status', STATUS)
    const { socket, frames } = await connectWithProtocol(PROTOCOL_VERSION + 1)
    expect((frames()[0]!.result as { protocol: number }).protocol).toBe(PROTOCOL_VERSION)
    socket.write(encodeFrame({ jsonrpc: '2.0', method: 'window.command', params: { command: 'show' } }))
    for (const [id, method] of [[3, 'ping'], [4, 'library.hasTitle'], [5, 'shutdown']] as const) {
      socket.write(encodeFrame({ jsonrpc: '2.0', id, method, params: { reason: 'update' } }))
    }
    await waitFor(() => frames().length === 5, 'replies')
    const byId = new Map(frames().map(frame => [frame.id, frame]))
    expect(byId.get(3)).toMatchObject({ result: {} })
    expect(byId.get(4)).toMatchObject({ error: { code: -32601 } })
    expect(byId.get(5)).toMatchObject({ result: {} })
    expect(server.dsh).toBeNull()
    expect(seen).toEqual(['shutdown update'])
    // 告别照样发给它：它要知道该不该重新启动小程序。
    await server.stop('update')
    await waitFor(() => frames().length === 6, 'bye')
    expect(frames()[5]).toEqual({ jsonrpc: '2.0', method: 'bye', params: { reason: 'update' } })
  })
})

describe('connected hosts', () => {
  it('sends agent requests to the first Host and hands over when it leaves', async () => {
    const server = await serve()
    await expect(server.request('optimize.state', {})).rejects.toMatchObject({ code: 'promptx/dsh/offline' })
    const answer = (session: string): ConnectOptions['attach'] => (peer) => {
      peer.handle('host.openSettings', () => ({ open: session, navigated: false }))
    }
    const first = await connect({ profile: 'desktop', attach: answer('first') })
    const second = await connect({ profile: 'web', attach: answer('second') })
    first.peer.notify('host.state', hostState('dark'))
    second.peer.notify('host.state', hostState('light'))
    await second.peer.request('ping', {})
    // 只采用当前 Host 的状态和优化事件；窗口命令谁发都行。
    second.peer.notify('optimize.event', { type: 'session', session: null })
    second.peer.notify('window.command', { command: 'toggle' })
    await second.peer.request('ping', {})
    expect(seen).toEqual(['dsh 1 desktop', 'state dark', 'command toggle'])
    await expect(server.request('host.openSettings', {})).resolves.toMatchObject({ open: 'first' })

    seen = []
    first.close()
    await waitFor(() => seen.length === 2, 'handover')
    expect(seen).toEqual(['dsh 2 web', 'state light'])
    expect(server.dsh).toEqual({ id: 2, profile: 'web' })
    await expect(server.request('host.openSettings', {})).resolves.toMatchObject({ open: 'second' })

    second.close()
    await waitFor(() => server.dsh === null, 'offline')
    await connect({ profile: 'web' })
    expect(seen.slice(2)).toEqual(['dsh none', 'dsh 3 web'])
  })

  it('fails a request in flight when the Host disconnects', async () => {
    const server = await serve()
    const host = await connect({
      attach: (peer) => {
        peer.handle('optimize.start', () => new Promise(() => {}))
      },
    })
    const pending = server.request('optimize.start', { text: 'x' })
    const outcome = expect(pending).rejects.toMatchObject({ info: { code: 'promptx/channel/closed' } })
    await host.peer.request('ping', {})
    host.close()
    await outcome
  })

  it('broadcasts to every Host and replays the latest notifications to new ones', async () => {
    const server = await serve()
    const received: string[] = []
    const listen = (name: string): ConnectOptions['attach'] => (peer) => {
      peer.on('status', status => received.push(`${name} status ${status.visible}`))
      peer.on('settings', settings => received.push(`${name} settings ${settings.effectiveLibraryDir}`))
    }
    await connect({ attach: listen('a') })
    server.broadcast('status', STATUS)
    server.broadcast('status', { ...STATUS, visible: true })
    await waitFor(() => received.length === 2, 'status')
    await connect({ attach: listen('b') })
    await waitFor(() => received.length === 3, 'replayed status')
    server.broadcast('settings', { config: DEFAULT_APP_CONFIG, effectiveLibraryDir: '/new' })
    await waitFor(() => received.length === 5, 'settings')
    expect(received.slice(0, 3)).toEqual(['a status false', 'a status true', 'b status true'])
    expect(received.slice(3).sort()).toEqual(['a settings /new', 'b settings /new'])
  })

  it('ignores a malformed host.state', async () => {
    await serve()
    const { peer } = await connect()
    for (const patch of [{ theme: 'pink' }, { locale: 'fr' }, { skillDirs: [1] }, { agentsHome: 3 }]) {
      peer.notify('host.state', { ...hostState('dark'), ...patch } as HostState)
    }
    await peer.request('ping', {})
    expect(seen).toEqual(['dsh 1 web'])
  })

  it('drops a Host that does not read any more', async () => {
    const server = await serve()
    const { socket, frames } = await connectWithProtocol(PROTOCOL_VERSION)
    expect(frames()).toHaveLength(2)
    socket.pause()
    const big = 'x'.repeat(1024 * 1024)
    for (let i = 0; i < MAX_PENDING_WRITE_BYTES / big.length + 4; i++) server.broadcast('settings', { config: DEFAULT_APP_CONFIG, effectiveLibraryDir: big })
    await waitFor(() => server.dsh === null, 'disconnected')
  })

  it.each(['user-quit', 'restart', 'update', 'runtime-delete', 'shutdown'] as const)('tells every Host why it leaves: %s', async (reason) => {
    const server = await serve()
    const hosts = [await connect(), await connect()]
    await server.stop(reason)
    for (const host of hosts) await expect(host.closed).resolves.toEqual({ bye: reason })
    // 退出时的断开不算换了 dsh。
    expect(seen).toEqual(['dsh 1 web'])
  })

  it('leaves without a reason when it crashes', async () => {
    const server = await serve()
    const host = await connect()
    const stopping = server.stop(null)
    // 崩溃时来不及等：文件在调用返回之前就已经删掉。
    expect(readdirSync(runFiles(root).dir)).toEqual([])
    await stopping
    await expect(host.closed).resolves.toEqual({ bye: null })
  })

  it('handles every method of the protocol tables', async () => {
    await serve()
    const { peer } = await connect()
    for (const method of HOST_REQUEST_METHODS) {
      if (method === 'hello' || method === 'auth') continue
      await expect(peer.request(method, { title: 'x', reason: 'update' } as never), method).resolves.toBeDefined()
    }
    expect(AGENT_METHODS).toContain('library.suggestMetadata')
  })
})
