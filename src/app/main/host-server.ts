// 小程序一侧的 socket 服务端：端点、口令、发现文件、认证，和连着的 dsh Host（V0.1.10 design-spec 3、4.6）。
// 改编自 dsh-todo 的 src/app/main/{endpoint,discovery,ipc-server,host-hub}.ts（同一维护者，MIT）。
// 只管传输、认证和「现在用哪个 Host」；方法的处理由 app.ts 注入。
//
// - 每次启动换一个不可预测的端点名和口令，只写在本人能读的文件里；不开 TCP 端口。
// - 认证前只接受 hello、auth，单帧不超过 64 KiB，5 秒内没完成就断开，同时最多 8 条。
// - 协议版本不同的 Host 照常完成认证，但只能用 ping 和 shutdown（让它能请旧的小程序退出换成新的），也不算「dsh 已连接」。
// - 当前 Host 是最早连上、还没断开的那个；它断开后换下一个。
// 口令、随机数、证明一律不写日志。

import { randomBytes } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import type { AppBuild } from '../../local/app-build.ts'
import { appProof, hostProof, isSecret, proofMatches, randomSecret } from '../../local/auth.ts'
import {
  isTempEndpoint,
  MAX_SOCKET_PATH_BYTES,
  PIPE_PREFIX,
  readDiscovery,
  runFiles,
  TEMP_DIR_PREFIX,
  type Discovery,
} from '../../local/discovery.ts'
import { PromptxError } from '../../shared/errors.ts'
import { encodeFrame, FrameDecoder } from '../../shared/ndjson.ts'
import {
  AUTH_TIMEOUT_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  MAX_FRAME_BYTES,
  MAX_PENDING_WRITE_BYTES,
  PRE_AUTH_MAX_FRAME_BYTES,
  PROTOCOL_VERSION,
  type AgentRequests,
  type AuthResult,
  type ByeReason,
  type CompanionNotifications,
  type HelloResult,
  type HostNotifications,
  type HostRequests,
} from '../../shared/protocol.ts'
import { RpcPeer } from '../../shared/rpc.ts'
import type { CompanionConfig, CompanionSettings, HostState } from '../../shared/types.ts'
import { errorCode, type CompanionLogger } from './logger.ts'

/** 小程序一侧的协议端：发小程序的请求和通知，处理 Host 的请求和通知。 */
type AppPeer = RpcPeer<AgentRequests, CompanionNotifications, HostRequests, HostNotifications>

/** 连着的 dsh，渲染进程看到的就是它（CompanionConfig.dsh）。 */
export type ConnectedDsh = NonNullable<CompanionConfig['dsh']>

/** 由 app.ts 处理的 Host 请求；hello、auth、ping 由这里自己处理。参数没有校验过形状。 */
export type HostRequestHandlers = {
  [M in Exclude<keyof HostRequests, 'hello' | 'auth' | 'ping'>]:
  (params: HostRequests[M]['params']) => HostRequests[M]['result'] | Promise<HostRequests[M]['result']>
}

/** 发给所有 Host 的通知。 */
type BroadcastMethod = Exclude<keyof CompanionNotifications, 'bye'>

const MAX_UNAUTHENTICATED = 8
/** 关闭时等已写出的帧（最后一条回复、bye）送完的上限。 */
const CLOSE_GRACE_MS = 500

export interface HostServerOptions {
  /** `<dsh 数据目录>/promptx` */
  root: string
  build: AppBuild
  /** 正在运行的安装副本目录。 */
  appDir: string
  /** 正在使用的 Electron 版本。 */
  electron: string
  logger: CompanionLogger
  /** 认证回复里带的设置。 */
  getSettings: () => CompanionSettings
  handlers: HostRequestHandlers
  /** 当前 Host 换了（没有时为 null）。 */
  onDshChange: (dsh: ConnectedDsh | null) => void
  /** 当前 Host 的外观和技能目录；换了当前 Host 时，新的那个之前报过就马上再调用一次。 */
  onHostState: (state: HostState) => void
  /** 任何一个 Host 都可以发。command 没有校验过。 */
  onWindowCommand: (params: HostNotifications['window.command']) => void
  /** 只有当前 Host 的才转来。 */
  onOptimizeEvent: (event: HostNotifications['optimize.event']) => void
  pid?: number
  authTimeoutMs?: number
}

interface Host {
  readonly socket: Socket
  readonly peer: AppPeer
  readonly profile: string
  /** 协议版本相同：可以当「已连接的 dsh」用。 */
  readonly compatible: boolean
  /** 它最近一次报告的状态。 */
  state: HostState | null
}

export class HostServer {
  readonly #options: HostServerOptions
  readonly #logger: CompanionLogger
  readonly #token = randomSecret()
  readonly #sockets = new Set<Socket>()
  /** 认证过的连接，按连上的先后排。 */
  readonly #hosts: Host[] = []
  /** 每种通知最近一次的内容：新连上的 Host 先补发一份。 */
  readonly #latest = new Map<BroadcastMethod, CompanionNotifications[BroadcastMethod]>()
  readonly #server: Server
  #endpoint: string | null = null
  #unauthenticated = 0
  #current: Host | null = null
  /** 当前 Host 换过几次，见 CompanionConfig.dsh。 */
  #dshId = 0
  #stopped = false

  constructor(options: HostServerOptions) {
    this.#options = options
    this.#logger = options.logger
    this.#server = createServer((socket) => {
      this.#accept(socket)
    })
    this.#server.on('error', (error) => {
      this.#logger.warn('host-server.error', { error: errorCode(error) })
    })
  }

  /** 当前连着的 dsh；没有时为 null。 */
  get dsh(): ConnectedDsh | null {
    return this.#current === null ? null : { id: this.#dshId, profile: this.#current.profile }
  }

  /** 开端点，写口令和发现文件。必须先拿到单实例锁（instance-lock.ts）：这里会清掉 run/ 里别人留下的文件。 */
  async start(): Promise<void> {
    const files = runFiles(this.#options.root)
    mkdirSync(files.dir, { recursive: true, mode: 0o700 })
    chmodSync(files.dir, 0o700)
    this.#removeLeftovers()
    const endpoint = createEndpoint(files.dir)
    this.#endpoint = endpoint
    await new Promise<void>((resolve, reject) => {
      this.#server.once('error', reject)
      this.#server.listen(endpoint, () => {
        this.#server.off('error', reject)
        resolve()
      })
    })
    if (process.platform !== 'win32') chmodSync(endpoint, 0o600)
    // 发现文件最后写：Host 看到它时，端点已经能连、口令也是这一次的。
    writePrivate(files.token, this.#token)
    const discovery: Discovery = { version: 1, pid: this.#options.pid ?? process.pid, endpoint }
    writePrivate(files.discovery, `${JSON.stringify(discovery)}\n`)
    this.#logger.info('host-server.listening')
  }

  /** 把要用 dsh 的请求发给当前 Host；没有连着的 dsh 时以 promptx/dsh/offline 失败。 */
  request<M extends keyof AgentRequests>(
    method: M,
    params: AgentRequests[M]['params'],
    options: { timeoutMs?: number } = {},
  ): Promise<AgentRequests[M]['result']> {
    if (this.#current === null) return Promise.reject(new PromptxError('promptx/dsh/offline'))
    return this.#current.peer.request(method, params, options)
  }

  /** 通知所有 Host；之后连上的也会先收到最近一次的内容。 */
  broadcast<M extends BroadcastMethod>(method: M, params: CompanionNotifications[M]): void {
    this.#latest.set(method, params)
    for (const host of this.#hosts) {
      if (host.compatible) host.peer.notify(method, params)
    }
  }

  /**
   * 向所有 Host 说明原因（bye），删掉发现文件、口令和 socket，等已写出的帧送完再断开。
   * bye 为 null：崩溃退出，不说原因，Host 会按意外退出重新启动小程序。文件在返回之前就已经删掉，来不及等的调用方可以不等。
   */
  async stop(bye: ByeReason | null): Promise<void> {
    if (this.#stopped) return
    this.#stopped = true
    for (const host of this.#hosts) {
      if (bye !== null) host.peer.notify('bye', { reason: bye })
      host.socket.end()
    }
    const drained = Promise.all([...this.#sockets].map(socket => new Promise<void>((resolve) => {
      socket.on('close', () => {
        resolve()
      })
    })))
    this.#removeFiles()
    this.#server.close()
    let timer: NodeJS.Timeout | undefined
    await Promise.race([drained, new Promise<void>((resolve) => {
      timer = setTimeout(resolve, CLOSE_GRACE_MS)
    })])
    clearTimeout(timer)
    for (const socket of this.#sockets) socket.destroy()
  }

  // ───────────────────────────── 文件 ─────────────────────────────

  /** 上一个小程序没有正常退出时留下的发现文件、口令和 socket。 */
  #removeLeftovers(): void {
    const files = runFiles(this.#options.root)
    const old = readDiscovery(this.#options.root)
    if (old !== null) removeEndpoint(old.endpoint)
    rmSync(files.discovery, { force: true })
    rmSync(files.token, { force: true })
    for (const name of readdirSync(files.dir)) {
      if (name.endsWith('.sock')) rmSync(join(files.dir, name), { force: true })
    }
  }

  #removeFiles(): void {
    if (this.#endpoint === null) return
    try {
      // 本进程卡住很久、锁被接管之后，这些文件已经是另一个小程序的，不能动。
      if (readDiscovery(this.#options.root)?.endpoint === this.#endpoint) {
        const files = runFiles(this.#options.root)
        rmSync(files.discovery, { force: true })
        rmSync(files.token, { force: true })
      }
      removeEndpoint(this.#endpoint)
    } catch (error) {
      this.#logger.warn('host-server.cleanup-failed', { error: errorCode(error) })
    }
  }

  // ───────────────────────────── 连接和认证 ─────────────────────────────

  #accept(socket: Socket): void {
    // 先挂 error：对方断开时的 ECONNRESET 不能变成未捕获的异常。真正的处理在 close 里。
    socket.on('error', () => {})
    if (this.#stopped || this.#unauthenticated >= MAX_UNAUTHENTICATED) {
      socket.destroy()
      return
    }
    this.#sockets.add(socket)
    this.#unauthenticated += 1
    let host: Host | null = null
    let hello: { protocol: number; profile: string; hostNonce: string; appNonce: string } | null = null
    const timer = setTimeout(() => {
      refuse('timeout')
    }, this.#options.authTimeoutMs ?? AUTH_TIMEOUT_MS)
    const refuse = (why: string): void => {
      this.#logger.warn('host-server.refused', { why })
      socket.destroy()
    }

    // 认证前后各用一个解码器：Host 发完 hello、auth 都会等回复，同一块数据里不会混着两个阶段的帧。
    const handshake = new FrameDecoder({
      maxFrameBytes: PRE_AUTH_MAX_FRAME_BYTES,
      onReject: refuse,
      onFrame: (message) => {
        if (socket.destroyed || host !== null) return
        const { id, method, params } = asRequest(message)
        if (hello === null && method === 'hello') {
          const { protocol, profile, hostNonce } = params
          if (typeof protocol !== 'number' || typeof profile !== 'string' || !isSecret(hostNonce)) {
            refuse('invalid-hello')
            return
          }
          hello = { protocol, profile: profile.slice(0, 200), hostNonce, appNonce: randomSecret() }
          const result: HelloResult = {
            protocol: PROTOCOL_VERSION,
            appNonce: hello.appNonce,
            appProof: appProof(this.#token, hostNonce, hello.appNonce),
          }
          socket.write(encodeFrame({ jsonrpc: '2.0', id, result }))
          return
        }
        if (hello === null || method !== 'auth' || !proofMatches(hostProof(this.#token, hello.hostNonce, hello.appNonce), params.hostProof)) {
          refuse(hello !== null && method === 'auth' ? 'wrong-proof' : 'not-authenticated')
          return
        }
        clearTimeout(timer)
        this.#unauthenticated -= 1
        host = this.#createHost(socket, hello)
        const result: AuthResult = {
          pid: this.#options.pid ?? process.pid,
          appVersion: this.#options.build.version,
          build: this.#options.build.build,
          electron: this.#options.electron,
          appDir: this.#options.appDir,
          settings: this.#options.getSettings(),
        }
        // 先回复 auth，再登记（登记时会发通知）：Host 收到回复之后才开始用这条连接。
        socket.write(encodeFrame({ jsonrpc: '2.0', id, result }))
        this.#attach(host)
      },
    })
    const decoder = new FrameDecoder({
      maxFrameBytes: MAX_FRAME_BYTES,
      onFrame: (message) => {
        host?.peer.receive(message)
      },
      onReject: (reason) => {
        // 坏帧只记日志，不断开连接（design-spec 5.3）。
        this.#logger.warn('frame.rejected', { reason })
      },
    })
    socket.on('data', (chunk) => {
      ;(host === null ? handshake : decoder).push(chunk)
    })
    socket.on('close', () => {
      clearTimeout(timer)
      this.#sockets.delete(socket)
      if (host === null) this.#unauthenticated -= 1
      else this.#detach(host)
    })
  }

  #createHost(socket: Socket, hello: { protocol: number; profile: string }): Host {
    const compatible = hello.protocol === PROTOCOL_VERSION
    const peer: AppPeer = new RpcPeer({
      defaultTimeoutMs: DEFAULT_REQUEST_TIMEOUT_MS,
      send: (message) => {
        // RpcPeer 约定：传输已关闭时抛出，请求随即以 channel/closed 失败。
        if (!socket.writable) throw new PromptxError('promptx/channel/closed')
        if (socket.writableLength > MAX_PENDING_WRITE_BYTES) {
          this.#logger.warn('host-server.write-buffer-full')
          socket.destroy()
          throw new PromptxError('promptx/channel/closed', 'write buffer full')
        }
        socket.write(encodeFrame(message))
      },
      onProblem: (problem) => {
        // problem 是方法名和固定的原因，不含参数。
        this.#logger.warn('rpc.problem', { problem: problem.replace(/[^A-Za-z0-9_.:/@+-]/g, '_') })
      },
    })
    const host: Host = { socket, peer, profile: hello.profile, compatible, state: null }
    const { handlers } = this.#options
    peer.handle('ping', () => ({}))
    peer.handle('shutdown', handlers.shutdown)
    if (!compatible) return host
    peer.handle('library.hasTitle', handlers['library.hasTitle'])
    peer.handle('settings.update', handlers['settings.update'])
    peer.handle('e2e.run', handlers['e2e.run'])
    peer.on('host.state', (raw) => {
      const state = parseHostState(raw)
      if (state === null) {
        this.#logger.warn('host-state.invalid')
        return
      }
      host.state = state
      if (host === this.#current) this.#options.onHostState(state)
    })
    peer.on('window.command', this.#options.onWindowCommand)
    peer.on('optimize.event', (event) => {
      if (host === this.#current) this.#options.onOptimizeEvent(event)
    })
    return host
  }

  #attach(host: Host): void {
    this.#hosts.push(host)
    this.#logger.info('host.connected', { compatible: host.compatible, hosts: this.#hosts.length })
    if (!host.compatible) return
    for (const [method, params] of this.#latest) host.peer.notify(method, params)
    this.#selectCurrent()
  }

  #detach(host: Host): void {
    host.peer.close()
    this.#hosts.splice(this.#hosts.indexOf(host), 1)
    this.#logger.info('host.disconnected', { hosts: this.#hosts.length })
    // 正在退出：不用再换当前 Host，界面也要关了。
    if (!this.#stopped) this.#selectCurrent()
  }

  #selectCurrent(): void {
    const next = this.#hosts.find(host => host.compatible) ?? null
    if (next === this.#current) return
    this.#current = next
    if (next !== null) this.#dshId += 1
    this.#options.onDshChange(this.dsh)
    if (next !== null && next.state !== null) this.#options.onHostState(next.state)
  }
}

/** 这次启动的端点。名字不可预测，路径超长时改放到系统临时目录下新建的私有目录。 */
function createEndpoint(runDir: string): string {
  const name = randomBytes(16).toString('hex')
  if (process.platform === 'win32') return `${PIPE_PREFIX}${name}`
  const endpoint = join(runDir, `s-${name}.sock`)
  if (Buffer.byteLength(endpoint) <= MAX_SOCKET_PATH_BYTES) return endpoint
  // mkdtemp 建的目录就是 0700。
  return join(mkdtempSync(join(tmpdir(), TEMP_DIR_PREFIX)), 's.sock')
}

function removeEndpoint(endpoint: string): void {
  // 命名管道随服务端关闭由系统回收。
  if (process.platform === 'win32') return
  rmSync(endpoint, { force: true })
  if (isTempEndpoint(endpoint)) rmSync(dirname(endpoint), { recursive: true, force: true })
}

/** 写临时文件再改名：Host 随时可能在读。 */
function writePrivate(file: string, content: string): void {
  const temp = `${file}.tmp`
  writeFileSync(temp, content, { mode: 0o600 })
  renameSync(temp, file)
}

function asRequest(message: unknown): { id: unknown; method: unknown; params: Record<string, unknown> } {
  const { id, method, params } = (typeof message === 'object' && message !== null ? message : {}) as Record<string, unknown>
  return { id, method, params: typeof params === 'object' && params !== null ? params as Record<string, unknown> : {} }
}

/** host.state 会存进设置文件、技能目录会用来判断库能放在哪里：字段不合格时整条忽略。 */
function parseHostState(raw: unknown): HostState | null {
  if (typeof raw !== 'object' || raw === null) return null
  const { locale, theme, skillDirs, agentsHome } = raw as Record<string, unknown>
  if (locale !== null && locale !== 'zh' && locale !== 'en') return null
  if (theme !== 'light' && theme !== 'dark' && theme !== 'system') return null
  if (!Array.isArray(skillDirs) || !skillDirs.every(dir => typeof dir === 'string')) return null
  if (agentsHome !== null && typeof agentsHome !== 'string') return null
  return { locale, theme, skillDirs, agentsHome }
}
