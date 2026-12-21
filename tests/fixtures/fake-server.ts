// 手写的 socket 服务端，扮演 HostServer 扮演不了的小程序：别的协议版本、错误的证明、乱发消息。

import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Socket } from 'node:net'
import { join } from 'node:path'
import { appProof, randomSecret } from '../../src/local/auth.ts'
import { PIPE_PREFIX, runFiles } from '../../src/local/discovery.ts'
import { encodeFrame, FrameDecoder } from '../../src/shared/ndjson.ts'
import { MAX_FRAME_BYTES } from '../../src/shared/protocol.ts'
import { DEFAULT_APP_CONFIG } from './app-config.ts'

export interface FakeServerOptions {
  protocol?: number
  version?: string
  pid?: number
  /** 算证明用的口令，默认就是写进文件的那个。 */
  proofToken?: string
  /** 刚连上时先发出去的原始数据。 */
  greeting?: string
  /** 收下消息但从不回复。 */
  silent?: boolean
  onAuthenticated?: (socket: Socket) => void
  onShutdown?: () => void
}

export interface FakeServer {
  endpoint: string
  token: string
  connections: () => number
  /** 收到的消息的方法名。 */
  requests: () => string[]
  close: () => Promise<void>
}

export async function startFakeServer(root: string, options: FakeServerOptions = {}): Promise<FakeServer> {
  const token = randomSecret()
  const name = randomSecret().slice(0, 32)
  const files = runFiles(root)
  const endpoint = process.platform === 'win32' ? `${PIPE_PREFIX}${name}` : join(files.dir, `s-${name}.sock`)
  const requests: string[] = []
  const sockets = new Set<Socket>()
  let connections = 0
  const server = createServer((socket) => {
    connections += 1
    sockets.add(socket)
    socket.on('error', () => {})
    socket.on('close', () => sockets.delete(socket))
    if (options.greeting !== undefined) socket.write(options.greeting)
    const decoder = new FrameDecoder({
      maxFrameBytes: MAX_FRAME_BYTES,
      onFrame: (message) => {
        const { id, method, params } = message as { id?: number; method: string; params: { hostNonce: string } }
        requests.push(method)
        if (options.silent === true) return
        const reply = (result: unknown): void => {
          socket.write(encodeFrame({ jsonrpc: '2.0', id, result }))
        }
        if (method === 'hello') {
          const appNonce = randomSecret()
          reply({ protocol: options.protocol ?? 10, appNonce, appProof: appProof(options.proofToken ?? token, params.hostNonce, appNonce) })
        } else if (method === 'auth') {
          reply({
            pid: options.pid ?? process.pid,
            appVersion: options.version ?? '0.1.10',
            build: 'cccccccccccc',
            electron: '44.0.0',
            appDir: '/app',
            settings: { config: DEFAULT_APP_CONFIG, effectiveLibraryDir: '/library' },
          })
          options.onAuthenticated?.(socket)
        } else if (method === 'shutdown') {
          reply({})
          options.onShutdown?.()
        }
      },
    })
    socket.on('data', (chunk) => {
      decoder.push(chunk)
    })
  })
  mkdirSync(files.dir, { recursive: true })
  await new Promise<void>((resolve) => {
    server.listen(endpoint, resolve)
  })
  writeFileSync(files.token, token)
  writeFileSync(files.discovery, JSON.stringify({ version: 1, pid: options.pid ?? process.pid, endpoint }))
  return {
    endpoint,
    token,
    connections: () => connections,
    requests: () => requests,
    close: () => {
      rmSync(files.discovery, { force: true })
      for (const socket of sockets) socket.destroy()
      return new Promise((resolve) => {
        server.close(() => {
          resolve()
        })
      })
    },
  }
}
