// 各服务的接口，实现在对应的功能域目录里。库和草稿由小程序主进程使用（app/main/backend.ts），
// 优化、运行时、小程序连接由 Host 使用（host.ts）。这里只有类型，小程序 import 它不会带进 dsh 的代码。

import type { Logger } from '@deepseek-ai/cordis'
import type { AppBuild } from './local/app-build.ts'
import type {
  AgentRequests,
  AuthResult,
  CompanionNotifications,
  CompanionRequests,
  HostNotifications,
  HostRequests,
  ShutdownReason,
} from './shared/protocol.ts'
import type { RpcPeer } from './shared/rpc.ts'
import type {
  CompanionState,
  DraftRecord,
  ErrorInfo,
  LibraryListParams,
  LibraryListResult,
  LibraryReadResult,
  MetaResult,
  OptimizeEvent,
  OptimizeSession,
  RestoreResult,
  RuntimeSource,
  RuntimeStatus,
  SaveResult,
  TrashEntry,
  TrashListResult,
} from './shared/types.ts'

/** 只记状态和错误的日志接口（cordis Logger 的子集），方便测试替换。 */
export type HostLogger = Pick<Logger, 'debug' | 'info' | 'warn' | 'error'>

// ───────────────────────────── 库（src/library/service.ts） ─────────────────────────────

export interface LibraryServiceOptions {
  /**
   * 当前库目录（配置变了会返回新值），正常是绝对路径。手改设置文件写进去的相对路径不按当前目录解析、原样传进来，
   * 库服务据此报 library-dir-relative（审查 H5）。
   */
  getRoot: () => string
  /** 新建 Prompt 提取不到标题时用的占位标题（按界面语言）。 */
  untitledTitle: () => string
  now?: () => Date
  /** 生成 id 的随机字节，测试时可以固定。 */
  randomBytes?: (size: number) => Uint8Array
  /**
   * 每次操作前重新检查库目录的位置限制（design-spec 7.4，配置可能被手改）。返回 null 表示可以用；
   * 返回错误时 list 报 unavailable，其他操作抛 promptx/library/unavailable。
   */
  checkRoot?: (root: string) => Promise<ErrorInfo | null>
  /** 扫描时要跳过的目录（realpath）：dsh 数据目录、已知技能目录、`<dsh>/promptx`。 */
  skipRealpaths?: () => readonly string[]
  /**
   * 跨进程锁所在的目录，传 `<dsh>/promptx/locks`（用到时才建），和单实例锁、全局快捷键锁在一起。回收站记录锁是其中的 `trash-<回收站目录 realpath 的哈希>.lock`，
   * 不放进库目录：库里的东西可能来自共享仓库或同步工具，预先放好的锁文件能让删除、恢复和之后的保存全部卡住（审查 SEC-03）。
   * 已知限制：不同 DSH_HOME 的 dsh 共用同一个库时，彼此的回收站记录读改写不互相协调。
   */
  lockDir: string
}

export interface LibraryApi {
  list(params: LibraryListParams): Promise<LibraryListResult>
  folders(libraryDir: string): Promise<{ folders: string[] }>
  createFolder(name: string, libraryDir: string): Promise<{ folder: string }>
  deleteFolder(folder: string, libraryDir: string): Promise<{ trashFile: string }>
  read(relPath: string): Promise<LibraryReadResult>
  /** requestId：新建文件时用于去重，同一个 requestId 重发返回已经建好的文件（进程内记住最近的 100 个）。 */
  save(params: CompanionRequests['library.save']['params']): Promise<SaveResult>
  updateMeta(params: CompanionRequests['library.updateMeta']['params']): Promise<MetaResult>
  delete(relPath: string): Promise<{ trashFile: string }>
  trashList(query: string): Promise<TrashListResult>
  trashRead(file: string): Promise<{ entry: TrashEntry; body: string }>
  trashRestore(params: CompanionRequests['trash.restore']['params']): Promise<RestoreResult>
  /** 库目录变了：丢掉索引缓存。 */
  reset(): void
}

// ───────────────────────────── 草稿（src/draft/file-store.ts） ─────────────────────────────

/** 草稿存取。记录损坏、版本不认识、读不出来时一律失败（fail closed），不会被当成「没有记录」（design-spec 4.5）。 */
export interface DraftApi {
  /** 没有记录时返回 null；读不出来或记录不合法时抛 PromptxError('promptx/draft/unreadable')，可以再调用一次重试。成功后才允许 save。 */
  load(): Promise<DraftRecord | null>
  /** 还没有成功 load 过时抛 promptx/draft/unreadable；写入失败抛 promptx/draft/write-failed。 */
  save(input: CompanionRequests['entryDraft.save']['params']): Promise<{ updatedAt: string }>
  /** 进程马上退出时调用：还有保存没写完，就同步写完最新的一份。写不进去时抛系统错误。 */
  flushSync(): void
}

// ───────────────────────────── 优化（src/optimize/service.ts） ─────────────────────────────

/** dsh 当前默认模型（agentDefaultModel.currentSelection() 的结果）。 */
export interface ModelSelection {
  provider: string
  model: string
  reasoningEffort?: string
}

export interface OptimizeServiceOptions {
  /** dsh 的 llm 服务；不存在时返回 undefined。类型用宽松的接口，避免和 dsh-llm 的具体实现耦合。 */
  getLlm: () => LlmLike | undefined
  getModel: () => ModelSelection | undefined
  /** 配置里的优化指令（可能为空白）。 */
  getInstruction: () => string
  getLocale: () => 'zh' | 'en'
  emit: (event: OptimizeEvent) => void
  /** 生成助手消息（dsh-llm 的 createAssistantMessage），测试时可以替换。 */
  createAssistantMessage: (text: string, source: { provider: string; model: string }) => unknown
  now?: () => number
}

/** 用到的 llm 服务子集。 */
export interface LlmLike {
  stream(options: {
    provider: string
    model: string
    reasoningEffort?: string
    system?: string
    messages: unknown[]
    signal?: AbortSignal
    purpose?: string
  }): AsyncIterable<LlmChunk>
  resolveModelInfo(provider: string, model: string, signal?: AbortSignal): Promise<{ name: string }>
}

/** 流式输出的块（只列 PromptX 用到的字段）。 */
export type LlmChunk =
  | { type: 'text-delta'; index: number; text: string }
  | { type: 'finish'; reason: { kind: 'stop' | 'tool-calls' | 'max-tokens' } | { kind: 'aborted' | 'error'; failure: { code: string; message: string } } }
  | { type: string }

export interface OptimizeApi {
  start(text: string): Promise<OptimizeSession>
  followup(text: string): Promise<OptimizeSession>
  retry(roundId: string): Promise<OptimizeSession>
  cancel(): OptimizeSession | null
  clear(): void
  state(): OptimizeSession | null
  dispose(): void
}

// ───────────────────────────── 运行时（src/companion/runtime.ts） ─────────────────────────────

export interface RuntimeManagerOptions {
  /** `<dsh>/promptx/runtime` */
  root: string
  getSource: () => RuntimeSource
  /** 本 profile 的名字和哈希：运行时目录在所有 profile 间共享，用租约记下谁在用哪个版本。 */
  profile: { name: string; hash: string }
  /** 启动入口的脚本内容（没有时为空串）：清理时保留它指着的版本。 */
  launcherScript?: () => Promise<string>
  platform?: string
  arch?: string
  /** 测试时替换下载地址；默认是镜像和 GitHub Releases。 */
  baseUrls?: { mirror: string; official: string }
  /** 测试时替换版本和校验值。 */
  release?: { version: string; file: string; sha256: string; size: number }
  /** 测试时替换解压实现。默认：macOS ditto、Windows tar.exe、Linux unzip。 */
  extract?: (zipFile: string, destDir: string) => Promise<void>
  fetch?: typeof fetch
  logger?: HostLogger
  /** 超时（毫秒），测试时调小。 */
  timeouts?: { connectMs?: number; stallMs?: number }
  /** 至少要有的空闲磁盘空间（字节）。 */
  requiredFreeBytes?: number
}

export interface RuntimeInstall {
  /** Electron 可执行文件的绝对路径。 */
  executable: string
  /** 版本目录。 */
  dir: string
}

export interface RuntimeApi {
  status(): RuntimeStatus
  /**
   * 确保运行时可用：已安装就直接返回；否则下载、校验、解压。同一时间只有一个任务，重复调用共享结果。
   * 暂停状态（删除运行时之后）下不下载，抛 promptx/runtime/download-failed 并保持 missing。
   */
  ensure(signal?: AbortSignal): Promise<RuntimeInstall>
  /** 解除暂停（配置页「下载」「重试」）。 */
  resume(): void
  /** 小程序启动前登记租约，退出后释放；清理和删除不会动有存活租约的版本。 */
  acquireLease(version: string, pid: number): Promise<void>
  /** 带上 pid 时只释放这个进程的租约：旧小程序晚到的退出事件不会删掉新小程序的租约。 */
  releaseLease(pid?: number): Promise<void>
  /**
   * 删除运行时（调用方先停本 profile 的小程序）。其他 profile 的存活租约所在的版本不删，返回它们；
   * 之后进入暂停状态。
   */
  remove(): Promise<{ removed: string[]; inUseBy: Array<{ profile: string; version: string }> }>
  onChange(listener: (status: RuntimeStatus) => void): () => void
  dispose(): void
}

// ───────────────────────────── 小程序进程（src/companion/connector.ts） ─────────────────────────────

/** Host 一侧的协议端：发 Host 的请求和通知，处理小程序的请求和通知。 */
export type HostPeer = RpcPeer<HostRequests, HostNotifications, AgentRequests, CompanionNotifications>

export interface LaunchSpec {
  executable: string
  args: string[]
  env: Record<string, string>
  cwd: string
}

/** 本进程启动的小程序怎么结束的。error：进程根本没起来的原因。 */
export interface CompanionExit {
  code: number | null
  signal: string | null
  error?: string
}

export interface ConnectorOptions {
  /** `<dsh 数据目录>/promptx` */
  root: string
  /** 本 profile 的名字，小程序显示用。 */
  profile: string
  /** 插件包里的小程序版本和构建号（readAppBuild(resolveAppDir())），据此决定要不要更新正在运行的小程序。 */
  readBuild: () => AppBuild
  /** 启动或更新之前调用：确保运行时可用、安装副本、写启动入口，给出启动命令（运行时没准备好时会等待）。stop() 时 signal 被中止。 */
  prepareLaunch: (signal: AbortSignal) => Promise<LaunchSpec>
  /** 每次启动进程之前调用，这时已经确认没有小程序在运行（首次导入旧数据）。stop()、close() 时 signal 被中止，应当尽快返回。 */
  beforeSpawn?: (signal: AbortSignal) => Promise<void>
  /**
   * 认证通过后（包括协议不同、不会使用的小程序）和小程序进程退出后调用，用于登记、释放运行时租约。
   * connected 返回的 Promise 完成之后才会调用 prepareLaunch。close() 之后不再报告退出：小程序还在用运行时。
   */
  onProcess?: (event: { type: 'connected'; pid: number; electron: string } | { type: 'exited'; pid: number }) => Promise<void> | void
  /** 每次建立新连接时调用，用来注册请求和通知的处理函数（每个新 peer 都要注册一遍）。这时还不能发请求和通知。 */
  attach: (peer: HostPeer) => void
  /** 连上并决定使用这个小程序之后调用（state 已经是 running）。 */
  onReady?: (peer: HostPeer, app: AuthResult) => void
  onStateChange?: (state: CompanionState, error: ErrorInfo | undefined) => void
  logger?: HostLogger
  /** 时序参数（毫秒），测试时调小。 */
  timings?: {
    connectMs?: number
    startWaitMs?: number
    startPollMs?: number
    reconnectWaitMs?: number
    reconnectPollMs?: number
    watchMs?: number
    heartbeatMs?: number
    heartbeatTimeoutMs?: number
    heartbeatMissLimit?: number
    /** 小程序连着超过这么久，之前的失败就不算「连续」。 */
    restartWindowMs?: number
    restartLimit?: number
    backoffMs?: number[]
    shutdownGraceMs?: number
    exitWaitMs?: number
    killWaitMs?: number
  }
  /** 测试时替换：启动进程。 */
  spawn?: (spec: LaunchSpec, onExit: (exit: CompanionExit) => void) => { pid: number | undefined }
  /** 测试时替换：读一个进程的完整命令行，读不到时为 null。 */
  commandLine?: (pid: number) => Promise<string | null>
}

export interface ConnectorApi {
  state(): CompanionState
  error(): ErrorInfo | undefined
  /** 是否因为连续失败停止了自动重启。 */
  restartsExhausted(): boolean
  /** 当前可用的连接；没有时为 null。 */
  peer(): HostPeer | null
  /** 当前连着的小程序进程号；没有时为 undefined。 */
  pid(): number | undefined
  start(): void
  /**
   * 请小程序退出并等它结束，没连着时按发现文件找它。之后不会自动启动，start() 可以再启动；用户自己打开了小程序时照样连上。
   * runtime-delete 时没能结束它就抛 promptx/runtime/in-use。
   */
  stop(reason: ShutdownReason): Promise<void>
  /**
   * 断开并停止所有后台任务，之后的 start()、restart() 都不起作用（插件停用、dsh 退出）。不结束小程序；
   * 正在换成新的时先把新的启动起来再返回，不超过 4 秒。
   */
  close(reason: string): Promise<void>
  /** 手动重启：重置失败计数，新的启动命令准备好之后才结束旧的。马上返回；之后又有人调用 stop() 时以后来的为准。 */
  restart(): Promise<void>
}
