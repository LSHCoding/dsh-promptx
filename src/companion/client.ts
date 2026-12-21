// 连接小程序并完成双向认证（V0.1.10 design-spec 3）。改编自 dsh-todo 的 src/companion/client.ts（同一维护者，MIT）。
//
// - hello 带新的随机数 → 小程序回它的随机数和证明 → 用自己读到的口令核对，对不上立即断开。在此之前不发别的消息，
//   收到的也只认回复：端点可能被别的进程抢注，不能把请求交给冒充的小程序。
// - 然后发 auth（自己的证明），通过后这条连接才能使用。整个过程 5 秒内没完成就断开。
// - 小程序断开前会先发 bye 说明原因，closed 带上它，connector.ts 据此决定要不要重新启动小程序。
// 口令、随机数、证明一律不写日志。

import { createConnection, type Socket } from 'node:net'

import { appProof, hostProof, isSecret, proofMatches, randomSecret } from '../local/auth.ts'
import { errorDetail } from '../local/process-utils.ts'
import type { HostLogger, HostPeer } from '../services.ts'
import { PromptxError } from '../shared/errors.ts'
import { encodeFrame, FrameDecoder } from '../shared/ndjson.ts'
import {
  AUTH_TIMEOUT_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  MAX_FRAME_BYTES,
  MAX_PENDING_WRITE_BYTES,
  PRE_AUTH_MAX_FRAME_BYTES,
  PROTOCOL_VERSION,
  type AuthResult,
  type ByeReason,
} from '../shared/protocol.ts'
import { RpcPeer } from '../shared/rpc.ts'

export interface ConnectOptions {
  endpoint: string
  /** `<root>/run/token` 里的口令。 */
  token: string
  hostVersion: string
  profile: string
  /** 注册请求和通知的处理函数。对方的证明已经核对过，但认证还没完成，这时发出的请求以 channel/closed 失败、通知丢弃。 */
  attach: (peer: HostPeer) => void
  logger: HostLogger
  signal?: AbortSignal
  timeoutMs?: number
}

export interface CompanionConnection {
  readonly peer: HostPeer
  readonly app: AuthResult
  /** 小程序的协议版本。和本 Host 不同时，这条连接只能用 ping 和 shutdown。 */
  readonly protocol: number
  /** 连接断开（包括本地关闭）时完成，不会拒绝。bye 是小程序断开前说明的原因，没说就断开时为 null。 */
  readonly closed: Promise<{ bye: ByeReason | null }>
  close(): void
}

/** 连接并认证。失败时抛 PromptxError（超时是 handshake-timeout，其余是 channel/closed）；attach 抛出的错误原样抛出。 */
export async function connectCompanion(options: ConnectOptions): Promise<CompanionConnection> {
  options.signal?.throwIfAborted()
  const { logger } = options
  const socket = createConnection({ path: options.endpoint })
  let failure = new PromptxError('promptx/channel/closed')
  let bye: ByeReason | null = null
  // hello：只认回复；trusted：对方的证明核对过了；open：认证完成。
  let phase: 'hello' | 'trusted' | 'open' = 'hello'

  const peer: HostPeer = new RpcPeer({
    defaultTimeoutMs: DEFAULT_REQUEST_TIMEOUT_MS,
    send: (message) => {
      const method = (message as { method?: string }).method
      if (phase !== 'open' && method !== undefined && method !== 'hello' && method !== 'auth') {
        throw new PromptxError('promptx/channel/closed', 'not authenticated yet')
      }
      write(socket, message)
    },
    onProblem: (problem) => {
      logger.debug('companion channel: %s', problem)
    },
  })
  const fail = (detail: string): void => {
    failure = new PromptxError('promptx/channel/closed', detail)
    socket.destroy()
  }
  // 认证前后各用一个解码器：小程序认证前只回复 hello、之后等着 auth，同一块数据里不会混着两个阶段的帧。
  const handshake = new FrameDecoder({
    maxFrameBytes: PRE_AUTH_MAX_FRAME_BYTES,
    onFrame: (message) => {
      if (typeof message === 'object' && message !== null && 'method' in message) fail('unexpected message before authentication')
      else peer.receive(message)
    },
    onReject: (reason) => {
      fail(`bad frame before authentication: ${reason}`)
    },
  })
  const decoder = new FrameDecoder({
    maxFrameBytes: MAX_FRAME_BYTES,
    onFrame: (message) => {
      peer.receive(message)
    },
    onReject: (reason) => {
      // 坏帧只记日志，不断开连接（design-spec 5.3）。
      logger.debug('companion sent a bad frame: %s', reason)
    },
  })
  // 第一件事就挂 error 监听：连不上、对方断开时的 ENOENT、ECONNREFUSED、ECONNRESET 没人接就是未捕获的异常，会让整个 dsh 退出。
  socket.on('error', (error) => {
    failure = new PromptxError('promptx/channel/closed', errorDetail(error))
  })
  socket.on('data', (chunk) => {
    ;(phase === 'hello' ? handshake : decoder).push(chunk)
  })
  const closed = new Promise<{ bye: ByeReason | null }>((resolve) => {
    socket.on('close', () => {
      peer.close({ code: 'promptx/channel/closed' })
      resolve({ bye })
    })
  })

  const timer = setTimeout(() => {
    failure = new PromptxError('promptx/companion/handshake-timeout')
    socket.destroy()
  }, options.timeoutMs ?? AUTH_TIMEOUT_MS)
  const onAbort = (): void => {
    fail('aborted')
  }
  options.signal?.addEventListener('abort', onAbort, { once: true })
  try {
    const hostNonce = randomSecret()
    // socket 还没连上时写的数据由 Node 先存着，连上后发出。
    const hello = await handshakeRequest(peer.request('hello', {
      protocol: PROTOCOL_VERSION,
      hostVersion: options.hostVersion,
      profile: options.profile,
      hostNonce,
    }))
    if (!isSecret(hello.appNonce) || !proofMatches(appProof(options.token, hostNonce, hello.appNonce), hello.appProof)) {
      failure = new PromptxError('promptx/channel/closed', 'the companion could not prove its identity')
      throw failure
    }
    phase = 'trusted'
    peer.on('bye', ({ reason }) => {
      bye = reason
    })
    options.attach(peer)
    const app = await handshakeRequest(peer.request('auth', { hostProof: hostProof(options.token, hostNonce, hello.appNonce) }))
    phase = 'open'
    return {
      peer,
      app,
      protocol: hello.protocol,
      closed,
      close: () => {
        peer.close({ code: 'promptx/channel/closed' })
        socket.destroy()
      },
    }
  } catch (error) {
    socket.destroy()
    throw error
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', onAbort)
  }

  /** 请求失败时换成连接断开的真正原因（连不上、超时、坏帧），RpcPeer 只知道通道关了。 */
  async function handshakeRequest<T>(request: Promise<T>): Promise<T> {
    try {
      return await request
    } catch {
      throw failure
    }
  }
}

function write(socket: Socket, message: unknown): void {
  // RpcPeer 约定：传输已关闭时抛出，请求随即以 channel/closed 失败。
  if (!socket.writable) throw new PromptxError('promptx/channel/closed')
  if (socket.writableLength > MAX_PENDING_WRITE_BYTES) {
    // 小程序没在读（卡死、停在断点上）。destroy 的 close 事件是异步的，不会在 RpcPeer 的调用栈里重入。
    socket.destroy()
    throw new PromptxError('promptx/channel/closed', 'write buffer full')
  }
  socket.write(encodeFrame(message))
}
