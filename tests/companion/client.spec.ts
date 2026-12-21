import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { connectCompanion, type ConnectOptions } from '../../src/companion/client.ts'
import { encodeFrame } from '../../src/shared/ndjson.ts'
import { MAX_PENDING_WRITE_BYTES, PRE_AUTH_MAX_FRAME_BYTES } from '../../src/shared/protocol.ts'
import { startFakeServer, type FakeServer, type FakeServerOptions } from '../fixtures/fake-server.ts'
import { shortTempParent } from './helpers.ts'
import { failOnProcessProblems } from './process-traps.ts'

failOnProcessProblems()

let root = ''
let fake: FakeServer | null = null

beforeEach(async () => {
  root = await mkdtemp(join(shortTempParent(), 'px-'))
})

afterEach(async () => {
  await fake?.close()
  fake = null
  await rm(root, { recursive: true, force: true })
})

async function connect(server: FakeServerOptions, overrides: Partial<ConnectOptions> = {}) {
  fake = await startFakeServer(root, server)
  return connectCompanion({
    endpoint: fake.endpoint,
    token: fake.token,
    hostVersion: '0.1.10',
    profile: 'web',
    attach: () => {},
    logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    timeoutMs: 1_000,
    ...overrides,
  })
}

describe('connectCompanion', () => {
  it('refuses an impostor that cannot prove it knows the token, and sends it nothing else', async () => {
    let attached = false
    await expect(connect({ proofToken: 'd'.repeat(64) }, {
      attach: () => {
        attached = true
      },
    })).rejects.toMatchObject({ code: 'promptx/channel/closed', detail: 'the companion could not prove its identity' })
    expect(attached).toBe(false)
    expect(fake?.requests()).toEqual(['hello'])
  })

  it.each([
    ['a request', encodeFrame({ jsonrpc: '2.0', id: 1, method: 'host.openSettings', params: {} }), 'unexpected message before authentication'],
    ['an oversized frame', `"${'x'.repeat(PRE_AUTH_MAX_FRAME_BYTES)}"\n`, 'bad frame before authentication: oversized'],
  ])('disconnects when it gets %s before the proof', async (_name, greeting, detail) => {
    await expect(connect({ greeting })).rejects.toMatchObject({ detail })
  })

  it('fails early requests from attach() without breaking the connection', async () => {
    let early: Promise<unknown> | undefined
    const { peer, app } = await connect({ version: '0.3.0' }, {
      attach: (attached) => {
        attached.notify('window.command', { command: 'show' })
        early = attached.request('ping', {}).catch((error: unknown) => error)
      },
    })
    await expect(early).resolves.toMatchObject({ info: { code: 'promptx/channel/closed' } })
    expect(app.appVersion).toBe('0.3.0')
    expect(peer.closed).toBe(false)
    expect(fake?.requests()).toEqual(['hello', 'auth'])
  })

  it('delivers what the companion sends together with the auth reply', async () => {
    const got: string[] = []
    const { closed } = await connect({
      onAuthenticated: (socket) => {
        socket.write(encodeFrame({ jsonrpc: '2.0', method: 'status', params: { visible: true } }))
        socket.end(encodeFrame({ jsonrpc: '2.0', method: 'bye', params: { reason: 'update' } }))
      },
    }, {
      attach: (peer) => {
        peer.on('status', () => got.push('status'))
      },
    })
    await expect(closed).resolves.toEqual({ bye: 'update' })
    expect(got).toEqual(['status'])
  })

  it('reports an endpoint nobody listens on, an abort and a companion that never answers', async () => {
    fake = await startFakeServer(root, { silent: true })
    const options: ConnectOptions = {
      endpoint: fake.endpoint.replace(/.{6}(?=\.sock$)|.{6}$/, 'ffffff'),
      token: fake.token,
      hostVersion: '1',
      profile: 'web',
      attach: () => {},
      logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    }
    await expect(connectCompanion(options)).rejects.toMatchObject({ code: 'promptx/channel/closed', detail: expect.stringContaining('ENOENT') as string })
    await expect(connectCompanion({ ...options, endpoint: fake.endpoint, signal: AbortSignal.timeout(0) })).rejects.toMatchObject({ detail: 'aborted' })
    await expect(connectCompanion({ ...options, endpoint: fake.endpoint, timeoutMs: 50 })).rejects.toMatchObject({ code: 'promptx/companion/handshake-timeout' })
  })

  it('treats a write buffer above 8 MiB as a lost connection', async () => {
    const { peer, closed } = await connect({
      onAuthenticated: (socket) => {
        socket.pause()
      },
    })
    const big = 'x'.repeat(1024 * 1024)
    for (let i = 0; i < MAX_PENDING_WRITE_BYTES / big.length + 4; i++) {
      peer.notify('host.state', { locale: null, theme: 'system', skillDirs: [big], agentsHome: null })
    }
    await expect(closed).resolves.toEqual({ bye: null })
  })
})
