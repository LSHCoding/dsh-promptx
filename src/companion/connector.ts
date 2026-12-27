// Host 和常驻小程序的连接：发现、连接、更新、启动、心跳、断开后的恢复（V0.1.10 design-spec 5.1）。
// 小程序不是 Host 的子进程：它可能是上次的 dsh、另一个 dsh 或者用户自己启动的，dsh 退出后也继续运行。
// Host 只经 `<root>/run/` 的发现文件找到它，平时从不结束它；要它退出时先请它自己退（它要先写草稿）。
//
// 改编自本仓库 V0.1.9 的 supervisor.ts，它参照 Azetus/dsh-quorfloat（MIT，Copyright (c) 2026 Azetus）的 src/host/supervisor.ts：
// 连续 3 次失败后停止重试、按次数取退避、同一时间只有一个心跳在途、失去连接只处理一次。
//
// 每一轮（start、断开后的恢复、停下后的观察）有自己的 AbortSignal，新的一轮开始时上一轮就作废：
// 每次 await 之后都要看一眼 signal，作废的一轮不能再改状态、再启动进程。

import { execFile } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'

import { background } from '../background.ts'
import { compareVersions, type AppBuild } from '../local/app-build.ts'
import { readDiscovery, readToken } from '../local/discovery.ts'
import { errorDetail, pidAlive } from '../local/process-utils.ts'
import type { CompanionExit, ConnectorApi, ConnectorOptions, HostLogger, HostPeer, LaunchSpec } from '../services.ts'
import { PromptxError, toErrorInfo } from '../shared/errors.ts'
import {
  AUTH_TIMEOUT_MS,
  COMPANION_MARKER_ARG,
  PROTOCOL_VERSION,
  RENDERER_FATAL_EXIT_CODE,
  type ByeReason,
  type ShutdownReason,
} from '../shared/protocol.ts'
import type { CompanionState, ErrorInfo } from '../shared/types.ts'
import { connectCompanion, type CompanionConnection } from './client.ts'
import { spawnCompanion } from './launch.ts'

type Timings = Required<NonNullable<ConnectorOptions['timings']>>

export const DEFAULT_TIMINGS: Readonly<Timings> = {
  connectMs: AUTH_TIMEOUT_MS,
  // 第一次启动 Electron 较慢。
  startWaitMs: 20_000,
  startPollMs: 250,
  reconnectWaitMs: 15_000,
  reconnectPollMs: 500,
  watchMs: 2_000,
  heartbeatMs: 5_000,
  heartbeatTimeoutMs: 3_000,
  heartbeatMissLimit: 3,
  restartWindowMs: 30_000,
  restartLimit: 3,
  backoffMs: [500, 1_000, 2_000],
  // 小程序回复 shutdown 之前最多用 1.5 秒写草稿。
  shutdownGraceMs: 3_000,
  exitWaitMs: 3_000,
  killWaitMs: 1_000,
}

/** 等进程退出时隔多久看一次。它不一定是本进程的子进程，没有退出事件可用。 */
const EXIT_POLL_MS = 50

/**
 * close() 之后，等旧的小程序自己退出、等它被信号结束各最多这么久。dsh 退出时整个清理只有 5 秒，
 * 最坏是 2 秒加两次 0.5 秒。小程序写草稿最多用 1.5 秒。
 */
const CLOSE_EXIT_WAIT_MS = 2_000
const CLOSE_KILL_WAIT_MS = 500

/** 重启解决不了的失败（运行时没准备好、版本不匹配）：停在 failed，不计入重启预算。 */
class Unrecoverable extends Error {
  readonly info: ErrorInfo

  constructor(info: ErrorInfo) {
    super(info.code)
    this.info = info
  }
}

/** 本进程启动的那个小程序。 */
interface Child {
  readonly pid: number | undefined
  /** 怎么结束的；还在运行时为 null。 */
  exit: () => CompanionExit | null
}

export class CompanionConnector implements ConnectorApi {
  readonly #options: ConnectorOptions
  readonly #timings: Timings
  readonly #logger: HostLogger
  /** 小程序进程退出的观察：只在 close() 时中止，不随每一轮作废。 */
  readonly #disposal = new AbortController()
  #state: CompanionState = 'stopped'
  #error: ErrorInfo | undefined
  #exhausted = false
  /** 连续失败的次数。小程序稳定运行过 restartWindowMs 就重新数。 */
  #failures = 0
  #readyAt = 0
  #round = new AbortController()
  /** 认证过的连接。决定使用它之前（可能还要先更新）#ready 为 false。 */
  #connection: CompanionConnection | null = null
  #ready = false
  /** 当前连接的运行时租约写好了没有。 */
  #leased: Promise<void> = Promise.resolve()
  #child: Child | null = null
  #heartbeat: NodeJS.Timeout | undefined
  /** 最近一次连上的端点，用来认出「还是刚才那个小程序」。 */
  #lastEndpoint: string | null = null
  /** 版本相同、构建号不同时的更新已经做过：每个 Host 只做一次，避免两个装着不同构建的 dsh 来回替换。 */
  #rebuildUpdated = false
  #stopping: Promise<void> | null = null
  /** 正在结束旧的、启动新的（更新、配置页的重启）。做到一半不能丢下，stop() 和 close() 都要等它。 */
  #swapping: Promise<void> | null = null
  #startAfterStop = false
  /** close() 之后不再启动：插件卸载和配置页的重启撞在一起时，重启不能在卸载之后又拉起一个进程（审查 H2）。 */
  #closed = false
  #closedAt = Infinity
  /** close() 时完成。 */
  readonly #closing = new Promise<void>((resolve) => {
    this.#disposal.signal.addEventListener('abort', () => {
      resolve()
    }, { once: true })
  })

  constructor(options: ConnectorOptions) {
    this.#options = options
    this.#logger = options.logger ?? silentLogger
    this.#timings = { ...DEFAULT_TIMINGS, ...options.timings }
  }

  state(): CompanionState {
    return this.#state
  }

  error(): ErrorInfo | undefined {
    return this.#error === undefined ? undefined : { ...this.#error }
  }

  restartsExhausted(): boolean {
    return this.#exhausted
  }

  peer(): HostPeer | null {
    return this.#ready ? this.#connection?.peer ?? null : null
  }

  pid(): number | undefined {
    return this.#ready ? this.#connection?.app.pid : undefined
  }

  start(): void {
    if (this.#closed) return
    if (this.#stopping !== null) {
      // 正在停止：等停完再启动。
      this.#startAfterStop = true
      return
    }
    if (this.#state !== 'stopped' && this.#state !== 'failed') return
    this.#freshStart()
  }

  stop(reason: ShutdownReason): Promise<void> {
    // close() 之后小程序归自己管：晚到的重启、删除运行时请求不能再把它结束掉。
    if (this.#closed) return Promise.resolve()
    // 以最后一次调用为准：停止之前排队的 start() 作废。
    this.#startAfterStop = false
    if (this.#stopping !== null) return this.#stopping
    const stopping = this.#shutdown(reason).finally(() => {
      this.#stopping = null
      if (this.#startAfterStop) {
        this.#startAfterStop = false
        this.start()
      }
    })
    this.#stopping = stopping
    return stopping
  }

  /**
   * 换到一半时先换完再返回：旧的已经请走了，不启动新的，用户就没有小程序可用了。不等新的连上，也不超过 4 秒。
   */
  async close(reason: string): Promise<void> {
    if (!this.#closed) {
      this.#closed = true
      this.#closedAt = performance.now()
      this.#startAfterStop = false
      this.#logger.debug('companion connector closed: %s', reason)
      this.#disposal.abort()
      this.#round.abort()
      this.#dropConnection()?.close()
      this.#setState('stopped', undefined)
    }
    await Promise.allSettled([this.#swapping, this.#stopping])
  }

  /** 不等新的小程序连上就返回；新的启动命令没准备好时旧的照常运行，只记日志。 */
  restart(): Promise<void> {
    if (this.#closed) return Promise.resolve()
    if (this.#stopping !== null || this.#error?.code === 'promptx/companion/protocol-mismatch') {
      // 停完再启动；或者上次连上的比本插件新：只再连一次，不能把它换成旧的（它写的草稿和设置旧版本不一定认识）。
      this.start()
      return Promise.resolve()
    }
    // 正在换：再点一次没有别的事可做。放在上面的判断之后：stop() 可能正等着换完，这时要排队再启动。
    if (this.#swapping !== null) return Promise.resolve()
    this.#failures = 0
    this.#exhausted = false
    if (this.#connection !== null) {
      this.#begin(signal => this.#prepareAndReplace(signal, 'restart'))
    } else {
      this.#setState('starting', undefined)
      this.#begin(signal => this.#establish(signal, () => this.#tryConnect(signal), true))
    }
    return Promise.resolve()
  }

  // ───────────────────────────── 每一轮 ─────────────────────────────

  /** 作废上一轮，开始新的一轮。task 抛错时按失败处理。 */
  #begin(task: (signal: AbortSignal) => Promise<void>): void {
    this.#round.abort()
    if (this.#closed) return
    this.#round = new AbortController()
    const { signal } = this.#round
    background(this.#logger, 'companion connection', async () => {
      try {
        await task(signal)
      } catch (error) {
        if (signal.aborted) return
        // 没用上的连接不留着：小程序会一直以为这个 dsh 连着。
        this.#dropConnection()?.close()
        if (error instanceof Unrecoverable) this.#settle('failed', error.info)
        else this.#recordFailure(toErrorInfo(error))
      }
    })
  }

  /** 手动启动（含重启）：重置失败计数（F-06「手动重启」）。 */
  #freshStart(): void {
    this.#failures = 0
    this.#exhausted = false
    this.#setState('starting', undefined)
    this.#begin(signal => this.#establish(signal, () => this.#tryConnect(signal)))
  }

  /**
   * 先用 connect 找正在运行的小程序，没有就启动一个。
   * endOld：启动之前先结束连不上、但还在的那个（用户点了「重启小窗」）。
   */
  async #establish(signal: AbortSignal, connect: () => Promise<CompanionConnection | null>, endOld = false): Promise<void> {
    const running = await connect()
    if (running !== null) {
      await this.#use(running, signal)
      return
    }
    const spec = await this.#prepare(signal)
    // 准备期间（可能要下载运行时），另一个 dsh 或者用户可能已经启动了它。
    const started = await this.#tryConnect(signal)
    if (started !== null) {
      await this.#use(started, signal)
    } else if (endOld) {
      await this.#replace(signal, spec, 'restart')
    } else {
      await this.#options.beforeSpawn?.(signal)
      signal.throwIfAborted()
      this.#spawnApp(spec)
      await this.#meetApp(signal, false)
    }
  }

  /**
   * 刚连上的小程序：直接用，或者换成本插件带的新版本。准备新版本可能要下载 120 MB，协议相同时旧的先照常用
   * （优化事件、外观、心跳都要靠它）；协议不同的不能用，但同样登记租约、同样处理它的断开。
   * replaced：这一轮已经换过一次，不再换，免得和另一个 dsh 来回换个没完。
   */
  async #use(connection: CompanionConnection, signal: AbortSignal, replaced = false): Promise<void> {
    this.#hold(connection)
    const update = !replaced && this.#needsUpdate(connection)
    if (!update || connection.protocol === PROTOCOL_VERSION) this.#adopt(connection)
    if (update) await this.#prepareAndReplace(signal, 'update')
  }

  /**
   * 登记租约、听着它断开。认证之后马上做：准备更新时会清理旧的运行时，不能删掉它正在用的；
   * 准备期间用户从菜单栏退出了它，也要照退出处理，不能再启动一个。
   */
  #hold(connection: CompanionConnection): void {
    const { pid, electron } = connection.app
    this.#leased = (async () => {
      await this.#options.onProcess?.({ type: 'connected', pid, electron })
    })()
    background(this.#logger, 'companion lease', this.#leased)
    background(this.#logger, 'companion close', connection.closed.then(({ bye }) => {
      if (this.#connection === connection) this.#onClosed(pid, bye)
    }))
  }

  /** 准备好新的启动命令，再把正在运行的换掉。 */
  async #prepareAndReplace(signal: AbortSignal, reason: 'update' | 'restart'): Promise<void> {
    let spec: LaunchSpec
    try {
      spec = await this.#prepare(signal)
    } catch (error) {
      signal.throwIfAborted()
      if (!this.#ready) throw error
      // 没准备好（例如运行时下载失败），旧的照样能用：先用着，下次连上时再更新。
      this.#logger.warn('companion %s postponed: %s', reason, error instanceof Unrecoverable ? describe(error.info) : errorDetail(error))
      return
    }
    await this.#replace(signal, spec, reason)
  }

  /** 结束旧的，启动 spec。从这里开始就要做完：close() 会等它；只有 stop() 能让它停在旧的结束之后。 */
  async #replace(signal: AbortSignal, spec: LaunchSpec, reason: 'update' | 'restart'): Promise<void> {
    this.#setState('restarting', undefined)
    const connection = this.#dropConnection()
    const swap = async (): Promise<void> => {
      if (connection !== null) await this.#endApp(connection, reason)
      else await this.#endLeftover()
      if (!signal.aborted) await this.#options.beforeSpawn?.(signal)
      // close() 时只有真的请走了一个才补上新的。本来就没有连着的，首次导入可能刚被打断，这时启动出来的会是空的草稿和设置。
      if (signal.aborted && (!this.#closed || this.#stopping !== null || connection === null)) signal.throwIfAborted()
      this.#spawnApp(spec)
    }
    this.#swapping = swap()
    try {
      await this.#swapping
    } finally {
      this.#swapping = null
    }
    signal.throwIfAborted()
    await this.#meetApp(signal, true)
  }

  #needsUpdate(connection: CompanionConnection): boolean {
    const own = this.#ownBuild()
    if (own === null) return false
    const { appVersion, build } = connection.app
    const order = compareVersions(own.version, appVersion)
    if (order !== 0) return order > 0
    if (own.build === build || this.#rebuildUpdated) return false
    this.#rebuildUpdated = true
    return true
  }

  async #prepare(signal: AbortSignal): Promise<LaunchSpec> {
    // 旧的还在用着时状态仍是 running，下载进度由运行时那一栏显示。
    if (!this.#ready) this.#setState('waiting-runtime', undefined)
    let spec: LaunchSpec
    try {
      // 租约落盘之后才能准备：装好新的运行时会接着清理没有租约的旧版本。
      if (this.#connection !== null) await this.#leased
      spec = await this.#options.prepareLaunch(signal)
    } catch (error) {
      // 运行时没准备好（下载失败、平台不支持、删除后暂停）：重启解决不了，停在 failed，等用户在配置页处理。
      throw new Unrecoverable(toErrorInfo(error))
    }
    signal.throwIfAborted()
    return spec
  }

  #spawnApp(spec: LaunchSpec): void {
    if (!this.#closed) this.#setState('starting', undefined)
    let exit: CompanionExit | null = null
    const { pid } = (this.#options.spawn ?? spawnCompanion)(spec, (result) => {
      exit = result
    })
    this.#child = { pid, exit: () => exit }
    this.#logger.info('companion started (pid %s)', String(pid ?? 'none'))
  }

  /** 等刚启动的小程序连上。连上的也可能是另一个 dsh 同时启动的旧版本，所以照样要看要不要更新。 */
  async #meetApp(signal: AbortSignal, replaced: boolean): Promise<void> {
    const connection = await this.#waitForApp(signal, this.#timings.startWaitMs, this.#timings.startPollMs, this.#child)
    if (connection === null) {
      await this.#endChild(signal)
      throw new PromptxError('promptx/companion/handshake-timeout')
    }
    await this.#use(connection, signal, replaced)
  }

  /** 隔一会儿试连一次，直到连上（或 waitMs 之后返回 null）。 */
  async #waitForApp(signal: AbortSignal, waitMs: number, pollMs: number, child: Child | null): Promise<CompanionConnection | null> {
    const deadline = performance.now() + waitMs
    for (;;) {
      const connection = await this.#tryConnect(signal)
      if (connection !== null) return connection
      const exit = child?.exit() ?? null
      // 以 0 退出是没拿到单实例锁：另一个 dsh 或者用户刚好也启动了一个，接着等它。
      if (exit !== null && exit.code !== 0) throw exitError(exit)
      if (performance.now() >= deadline) return null
      await delay(pollMs, undefined, { signal })
    }
  }

  /** 按发现文件连一次；没有在运行的小程序、或者连不上时返回 null。 */
  async #tryConnect(signal: AbortSignal): Promise<CompanionConnection | null> {
    const { root, profile, attach } = this.#options
    const discovery = readDiscovery(root)
    const token = readToken(root)
    if (discovery === null || token === null || !pidAlive(discovery.pid)) return null
    let connection: CompanionConnection
    try {
      connection = await connectCompanion({
        endpoint: discovery.endpoint,
        token,
        hostVersion: this.#ownBuild()?.version ?? 'unknown',
        profile,
        attach: (peer) => {
          try {
            attach(peer)
          } catch (error) {
            // attach 是 Host 自己的代码，抛错是程序问题，再试也一样。
            throw new Unrecoverable(toErrorInfo(error))
          }
        },
        logger: this.#logger,
        signal,
        timeoutMs: this.#timings.connectMs,
      })
    } catch (error) {
      signal.throwIfAborted()
      if (error instanceof Unrecoverable) throw error
      this.#logger.debug('cannot connect to the companion: %s', errorDetail(error))
      return null
    }
    if (signal.aborted) {
      connection.close()
      signal.throwIfAborted()
    }
    this.#connection = connection
    this.#lastEndpoint = discovery.endpoint
    return connection
  }

  /** 使用这个小程序：running，开始心跳，断开时按原因处理。 */
  #adopt(connection: CompanionConnection): void {
    if (connection.protocol !== PROTOCOL_VERSION) {
      // 走到这里说明它不比本插件旧，换掉它解决不了；要升级的是这个 profile 的插件。
      throw new Unrecoverable({
        code: 'promptx/companion/protocol-mismatch',
        detail: `host ${PROTOCOL_VERSION}, companion ${connection.protocol}`,
      })
    }
    const { peer, app } = connection
    this.#ready = true
    this.#readyAt = performance.now()
    this.#setState('running', undefined)
    this.#logger.info('companion ready (pid %d, app %s-%s, electron %s)', app.pid, app.appVersion, app.build, app.electron)
    this.#startHeartbeat(connection)
    this.#guard('ready', () => this.#options.onReady?.(peer, app))
  }

  /** 放下当前连接（不关闭它）。之后它的断开、心跳都不再处理。 */
  #dropConnection(): CompanionConnection | null {
    const connection = this.#connection
    if (connection !== null) background(this.#logger, 'companion exit watch', this.#watchExit(connection.app.pid))
    // 稳定运行过一段时间：之前的失败不算「连续」。启动、等待的时间不算在内，否则每次都等满 20 秒的启动失败永远凑不够次数。
    if (this.#ready && performance.now() - this.#readyAt >= this.#timings.restartWindowMs) this.#failures = 0
    clearInterval(this.#heartbeat)
    this.#connection = null
    this.#ready = false
    return connection
  }

  /** 用过的小程序退出后告诉调用方（释放运行时租约）。它不是子进程，只能隔一会儿看一次。 */
  async #watchExit(pid: number): Promise<void> {
    const { signal } = this.#disposal
    while (pidAlive(pid)) {
      await delay(this.#timings.reconnectPollMs, undefined, { signal, ref: false }).catch(() => undefined)
      if (signal.aborted) return
    }
    await this.#options.onProcess?.({ type: 'exited', pid })
  }

  // ───────────────────────────── 断开与恢复 ─────────────────────────────

  #onClosed(pid: number, bye: ByeReason | null): void {
    this.#dropConnection()
    this.#logger.info('companion disconnected (%s)', bye ?? 'without a reason')
    if (bye === null) {
      this.#setState('restarting', undefined)
      this.#begin(async (signal) => {
        throw await this.#lossReason(pid, signal)
      })
    } else if (bye === 'restart' || bye === 'update') {
      // 它自己（或者请它更新的那个 dsh）会启动新的，等一会儿还没有再由这里启动。
      this.#setState('restarting', undefined)
      const { reconnectWaitMs, reconnectPollMs } = this.#timings
      this.#begin(signal => this.#establish(signal, () => this.#waitForApp(signal, reconnectWaitMs, reconnectPollMs, null)))
    } else {
      // 用户从菜单栏退出、系统关机、删除运行时：不自动启动。
      this.#settle('stopped', undefined)
    }
  }

  /** 没有说明就断开了：进程退出了，或者只是连接断了。 */
  async #lossReason(pid: number, signal: AbortSignal): Promise<PromptxError> {
    if (!(await this.#waitExit(pid, this.#timings.killWaitMs, 0, signal))) return new PromptxError('promptx/channel/closed')
    const child = this.#child?.pid === pid ? this.#child : null
    // Windows 上进程号先失效，退出事件稍后才到：等一等，否则丢了退出码，界面反复崩溃会被说成普通的退出。
    const deadline = performance.now() + this.#timings.killWaitMs
    while (child !== null && child.exit() === null && performance.now() < deadline) await delay(EXIT_POLL_MS, undefined, { signal })
    const exit = child?.exit() ?? null
    return exit === null ? new PromptxError('promptx/companion/exited') : exitError(exit)
  }

  /** 计入重启预算：连续第 3 次失败后停止重试（F-06）；否则按退避时间再试。 */
  #recordFailure(info: ErrorInfo): void {
    const { restartLimit, backoffMs } = this.#timings
    this.#failures += 1
    this.#logger.warn('companion lost: %s', describe(info))
    if (this.#failures >= restartLimit) {
      this.#exhausted = true
      this.#logger.error('companion failed %d times in a row; automatic restart stopped', this.#failures)
      this.#settle('failed', info)
      return
    }
    this.#setState('restarting', info)
    const backoff = backoffMs[Math.min(this.#failures, backoffMs.length) - 1] ?? 0
    this.#begin(async (signal) => {
      await delay(backoff, undefined, { signal, ref: false })
      await this.#establish(signal, () => this.#tryConnect(signal))
    })
  }

  /** 停在 stopped 或 failed：不再自己启动，只看着发现文件，用户自己打开了小程序就连上。 */
  #settle(state: 'stopped' | 'failed', error: ErrorInfo | undefined): void {
    this.#setState(state, error)
    // 只认停下之后启动的：还是刚才那个（版本不匹配、反复断开）时，再连也是同样的结果。
    const ignored = this.#lastEndpoint
    this.#begin(async (signal) => {
      for (;;) {
        await delay(this.#timings.watchMs, undefined, { signal, ref: false })
        const endpoint = readDiscovery(this.#options.root)?.endpoint
        if (endpoint === undefined || endpoint === ignored) continue
        const connection = await this.#tryConnect(signal)
        if (connection === null) continue
        this.#failures = 0
        this.#exhausted = false
        await this.#use(connection, signal)
        return
      }
    })
  }

  // ───────────────────────────── 心跳 ─────────────────────────────

  #startHeartbeat(connection: CompanionConnection): void {
    const { heartbeatMs, heartbeatTimeoutMs, heartbeatMissLimit } = this.#timings
    let inFlight = false
    let misses = 0
    const ping = async (): Promise<void> => {
      try {
        await connection.peer.request('ping', {}, { timeoutMs: heartbeatTimeoutMs })
        misses = 0
      } catch {
        // 连接已经断了或者放下了：由断开的流程处理，这里不算心跳失败。
        if (connection.peer.closed || this.#connection !== connection) return
        misses += 1
        this.#logger.debug('companion missed heartbeat %d/%d', misses, heartbeatMissLimit)
        if (misses >= heartbeatMissLimit) this.#onHeartbeatLost(connection, misses)
      } finally {
        inFlight = false
      }
    }
    this.#heartbeat = setInterval(() => {
      // 同一时间只有一个心跳在途。
      if (inFlight) return
      inFlight = true
      background(this.#logger, 'companion heartbeat', ping())
    }, heartbeatMs)
    this.#heartbeat.unref()
  }

  /** 小程序卡死了：结束它，再按意外退出处理。这个进程号是它自己在认证后报的，不会认错。 */
  #onHeartbeatLost(connection: CompanionConnection, misses: number): void {
    this.#dropConnection()
    connection.close()
    this.#setState('restarting', undefined)
    this.#begin(async (signal) => {
      await this.#terminate(connection.app.pid, signal)
      throw new PromptxError('promptx/companion/heartbeat-lost', `${misses} heartbeats missed`)
    })
  }

  // ───────────────────────────── 停止 ─────────────────────────────

  async #shutdown(reason: ShutdownReason): Promise<void> {
    this.#round.abort()
    // 正在换：等旧的结束。换的那一轮已经作废，不会再启动新的。
    await this.#swapping?.catch(() => undefined)
    if (this.#connection === null) {
      // 没连着不等于没在运行（用户刚打开、协议不匹配）：能连上就好好请它退出。
      await this.#tryConnect(this.#disposal.signal).catch(() => undefined)
    }
    const connection = this.#dropConnection()
    if (connection !== null) await this.#endApp(connection, reason)
    else await this.#endLeftover()
    this.#failures = 0
    this.#exhausted = false
    this.#settle('stopped', undefined)
    // 没能结束它（Windows 上没法核对进程，或者结束不掉）：运行时还在用，不能删。
    if (reason === 'runtime-delete' && (await this.#leftoverPid()) !== null) {
      throw new PromptxError('promptx/runtime/in-use', 'the companion is still running')
    }
  }

  /**
   * 请小程序退出：它先写草稿再回复，回复之后自己退出；不回复或者不退出才结束它。
   * 开始时连接已经断了的话只等一等，不发信号：没有连接就不能确定这个进程号还是它的。
   */
  async #endApp(connection: CompanionConnection, reason: ShutdownReason): Promise<void> {
    const { peer, app: { pid } } = connection
    const gone = peer.closed
    if (!gone) {
      const asked = peer.request('shutdown', { reason }, { timeoutMs: this.#timings.shutdownGraceMs }).then(() => undefined, (error: unknown) => {
        this.#logger.debug('companion did not answer shutdown: %s', errorDetail(error))
      })
      // dsh 要退出时不再等回复，直接看进程退没退。
      await Promise.race([asked, this.#closing])
    }
    if (!(await this.#waitExit(pid, this.#timings.exitWaitMs, CLOSE_EXIT_WAIT_MS)) && !gone) await this.#terminate(pid)
    connection.close()
  }

  /** 没有连接时：结束本进程启动的那个，以及发现文件里那个连不上的。 */
  async #endLeftover(): Promise<void> {
    await this.#endChild()
    // Windows 上没有轻便的办法读别的进程的参数，不处理。
    if (process.platform === 'win32') return
    const pid = await this.#leftoverPid()
    if (pid !== null) await this.#terminate(pid)
  }

  /** 本进程启动的小程序还没连上（或者连接断了）、进程还在：结束它。 */
  async #endChild(signal?: AbortSignal): Promise<void> {
    const child = this.#child
    if (child?.pid !== undefined && child.exit() === null) await this.#terminate(child.pid, signal)
  }

  /**
   * 连不上、但发现文件里的进程还活着（例如卡死了）。它没有通过认证，进程号可能已经被无关的进程复用，
   * 所以先核对它的参数里有本数据目录，对不上返回 null。Windows 上没法核对，当作是它。
   */
  async #leftoverPid(): Promise<number | null> {
    const pid = readDiscovery(this.#options.root)?.pid
    if (pid === undefined || !pidAlive(pid)) return null
    if (process.platform === 'win32') return pid
    const line = await (this.#options.commandLine ?? readCommandLine)(pid)
    // ps 把参数用空格连成一行，路径里也可能有空格：后面必须紧跟下一个开关（launch.ts 保证有），免得 `/a` 对上 `/a b`。
    if (line === null || !line.includes(` ${COMPANION_MARKER_ARG}=${this.#options.root} -`)) {
      this.#logger.warn('pid %d in the discovery file is not this companion; leaving it alone', pid)
      return null
    }
    return pid
  }

  /** SIGTERM → 等 1 秒 → SIGKILL → 再等 1 秒。Windows 上两个信号都是 TerminateProcess。signal 中止时停在半途（抛错）。 */
  async #terminate(pid: number, signal?: AbortSignal): Promise<void> {
    for (const name of ['SIGTERM', 'SIGKILL'] as const) {
      try {
        process.kill(pid, name)
      } catch (error) {
        // 进程已经不在，或者平台不支持这个信号。
        this.#logger.debug('companion kill(%s) failed: %s', name, errorDetail(error))
      }
      if (await this.#waitExit(pid, this.#timings.killWaitMs, CLOSE_KILL_WAIT_MS, signal)) return
    }
    this.#logger.warn('companion pid %d did not exit after SIGKILL', pid)
  }

  /** 等进程退出，最多 ms；close() 之后最多再等 closeMs（已经在等的也一样）。 */
  async #waitExit(pid: number, ms: number, closeMs: number, signal?: AbortSignal): Promise<boolean> {
    const start = performance.now()
    while (pidAlive(pid)) {
      if (performance.now() >= Math.min(start + ms, Math.max(start, this.#closedAt) + closeMs)) return false
      await delay(EXIT_POLL_MS, undefined, { signal })
    }
    return true
  }

  // ───────────────────────────── 杂项 ─────────────────────────────

  /** 插件包里的小程序版本；读不到（开发时还没构建）时为 null，这时不判断要不要更新。 */
  #ownBuild(): AppBuild | null {
    try {
      return this.#options.readBuild()
    } catch (error) {
      this.#logger.debug('cannot read the bundled companion build: %s', errorDetail(error))
      return null
    }
  }

  #setState(state: CompanionState, error: ErrorInfo | undefined): void {
    if (this.#state === state && this.#error?.code === error?.code && this.#error?.detail === error?.detail) return
    this.#state = state
    this.#error = error
    this.#guard('state', () => this.#options.onStateChange?.(state, error === undefined ? undefined : { ...error }))
  }

  /** 调用 Host 传进来的回调时兜底：Host 里任何未捕获的异常都会让整个 dsh 退出。 */
  #guard(label: string, body: () => void): void {
    try {
      body()
    } catch (error) {
      this.#logger.warn('companion %s listener failed: %s', label, errorDetail(error))
    }
  }
}

const silentLogger: HostLogger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
}

function describe(info: ErrorInfo): string {
  return info.detail === undefined ? info.code : `${info.code} (${info.detail})`
}

function exitError(exit: CompanionExit): PromptxError {
  if (exit.error !== undefined) return new PromptxError('promptx/companion/spawn-failed', exit.error)
  // 界面进程反复崩溃时小程序用约定的退出码退出，配置页据此显示「小窗界面反复崩溃」而不是笼统的意外退出（审查 CR-03）。
  if (exit.code === RENDERER_FATAL_EXIT_CODE) return new PromptxError('promptx/companion/renderer-gone', `code ${exit.code}`)
  return new PromptxError('promptx/companion/exited', exit.signal === null ? `code ${exit.code ?? 'unknown'}` : `signal ${exit.signal}`)
}

/**
 * 进程的完整命令行。坑：ps 按语言环境决定哪些字符可打印，C 语言环境下中文路径会被转义，参数就永远对不上，
 * 所以固定用 UTF-8（LC_ALL 优先于其他变量；macOS 自带 en_US.UTF-8，Linux 用 glibc、musl 都认的 C.UTF-8）。
 */
function readCommandLine(pid: number): Promise<string | null> {
  return new Promise((resolve) => {
    execFile('/bin/ps', ['-ww', '-o', 'command=', '-p', String(pid)], {
      timeout: 5_000,
      env: { LC_ALL: process.platform === 'darwin' ? 'en_US.UTF-8' : 'C.UTF-8' },
    }, (error, stdout) => {
      resolve(error === null ? stdout : null)
    })
  })
}
