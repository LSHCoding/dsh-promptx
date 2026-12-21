// Host 与小程序之间的通信协议：方法表、参数和结果类型。这是唯一来源；改协议要同时改两端和协议测试，
// 并提升 PROTOCOL_VERSION。帧格式见 ndjson.ts，请求与响应的处理见 rpc.ts。
//
// 小程序是常驻进程，开本机 socket；每个 dsh Host 连上来，互相认证之后按这里的方法表通信（V0.1.10 design-spec 3）。
// hello、auth、ping、shutdown、bye 的形状以后不改：版本不同的 Host 和小程序也要能完成认证，并让旧的小程序退出。

import type {
  Binding,
  AppConfig,
  CompanionSettings,
  CompanionStatus,
  ConfigUpdateResult,
  DraftRecord,
  EntryMetadataDraft,
  ErrorInfo,
  HostState,
  LibraryListParams,
  LibraryListResult,
  LibraryReadResult,
  MetaPatch,
  MetaResult,
  OptimizeEvent,
  OptimizeSession,
  PromptMetadata,
  RestoreResult,
  RestoreTarget,
  SaveMode,
  SaveResult,
  SettingsData,
  TextSelection,
  TrashEntry,
  TrashListResult,
} from './types.ts'

// 2：status 加了 locale 和 rendererError（审查 F5、CR-03）。
// 3：CompanionConfig 增加两个中文输入转换开关。
// 4：独立条目编辑恢复草稿，与主窗口草稿隔离。
// 5：新条目生成与确认元数据，独立编辑器可恢复未保存的标题和标签。
// 6：库文件夹管理与保存目标选择，CompanionConfig 携带窗口快捷键。
// 7：独立条目编辑器可在保存时移动文件。
// 8：设置窗口读写配置（settings.get、settings.update）。
// 9：window.command 增加 settings，dsh 插件页的「打开 PromptX 设置」让小程序打开设置窗口。
// 10：小程序常驻，改用本机 socket 和双向认证；库、草稿、设置由小程序自己读写，Host 只留要用 dsh 才能做的请求（V0.1.10）。
export const PROTOCOL_VERSION = 10

type Empty = Record<string, never>

/** Host 连上之后的第一个请求。profile 是显示用的 profile 名；hostNonce 是 32 字节随机数的十六进制。 */
export interface HelloParams {
  protocol: number
  hostVersion: string
  profile: string
  hostNonce: string
}

/** appProof 证明对方读得到这次启动的口令（计算方法见 src/local/auth.ts）。 */
export interface HelloResult {
  protocol: number
  appNonce: string
  appProof: string
}

export interface AuthResult {
  pid: number
  appVersion: string
  /** 小程序的构建号（lib/app/build.json）。 */
  build: string
  /** 正在使用的 Electron 版本，Host 据此登记运行时租约。 */
  electron: string
  /** 正在运行的安装副本目录，Host 清理旧副本时不删它。 */
  appDir: string
  settings: CompanionSettings
}

/** 小程序请 Host 断开时说明的原因。没有 bye 就断开，Host 按意外退出处理。 */
export type ByeReason = 'user-quit' | 'restart' | 'update' | 'runtime-delete' | 'shutdown'

/** Host 请小程序退出的原因。 */
export type ShutdownReason = 'restart' | 'update' | 'runtime-delete'

/** 端到端测试命令，小程序只在 --promptx-mode=e2e 时执行。 */
export type E2eCommand =
  | { action: 'core-path'; text: string }
  | { action: 'save-to-library' }
  /** 测试模式：经过真实子窗载入、编辑和保存，不能由普通运行模式调用。 */
  | { action: 'edit-entry'; relPath: string; text: string; metadata?: PromptMetadata; folder?: string }
  | { action: 'state' }
  | { action: 'toggle-chat' }
  /** 计时读取一条库条目（N-01 的 256 KiB 读取）。名字沿用库还在 Host 里时的叫法。 */
  | { action: 'host-read'; relPath: string }
  /** 转给小窗：在 size 字的草稿里插入一个字符，测到绘制完成的耗时（N-01）。 */
  | { action: 'typing-latency'; size: number }
  /** 打开设置窗口，经它的更新路径切换一次「¥ 转换」再改回（V0.1.6）。 */
  | { action: 'settings' }

export interface E2eResult {
  ok: boolean
  /** 各步骤耗时（毫秒）和观察到的状态，按命令不同而不同。 */
  data: Record<string, unknown>
  error?: ErrorInfo
}

export interface SmokeReport {
  windowCreated: boolean
  windowShown: boolean
  rendererReady: boolean
  editorMounted: boolean
  draftLoaded: boolean
  shortcut: CompanionStatus['shortcut']
  tray: boolean
  noSandbox: boolean
  /** 向窗口发 close 后进程没有退出、窗口变为隐藏（Windows 的 Alt+F4 等系统关闭只隐藏）。 */
  closeHides: boolean
}

/** 小程序在自己进程里处理的请求，不经过 socket。 */
export interface DataRequests {
  'draft.load': { params: Empty; result: { record: DraftRecord | null } }
  'draft.save': { params: { text: string; selection: TextSelection | null; binding: Binding | null }; result: { updatedAt: string } }
  'entryDraft.load': { params: Empty; result: { record: DraftRecord | null } }
  'entryDraft.save': { params: { text: string; selection: TextSelection | null; binding: Binding | null; entryMetadata?: EntryMetadataDraft }; result: { updatedAt: string } }
  'library.list': { params: LibraryListParams; result: LibraryListResult }
  'library.folders': { params: { libraryDir: string }; result: { folders: string[] } }
  'library.createFolder': { params: { name: string; libraryDir: string }; result: { folder: string } }
  'library.deleteFolder': { params: { folder: string; libraryDir: string }; result: { trashFile: string } }
  'library.read': { params: { relPath: string }; result: LibraryReadResult }
  'library.save': {
    params: {
      text: string
      binding: Binding | null
      folder: string | null
      mode: SaveMode
      /** 同一请求重发时返回已新建或移动的条目。 */
      requestId: string
      metadata?: Partial<PromptMetadata>
      libraryDir?: string
      folderMustExist?: boolean
      /** 仅用于已绑定的条目。空串表示库根目录。 */
      moveToFolder?: string
    }
    result: SaveResult
  }
  'library.updateMeta': { params: { relPath: string; patch: MetaPatch; addFrontMatter: boolean; tagPhrases?: boolean }; result: MetaResult }
  'library.delete': { params: { relPath: string }; result: { trashFile: string } }
  'trash.list': { params: { query: string }; result: TrashListResult }
  'trash.read': { params: { file: string }; result: { entry: TrashEntry; body: string } }
  /** target 为 alternative 时带上对话框里显示的替代路径；这个路径已被占用时 Host 再返回 occupied。 */
  'trash.restore': { params: { file: string; target: RestoreTarget; alternative: string | null; acceptModified: boolean; libraryDir?: string }; result: RestoreResult }
  /** 设置窗口要显示的配置和说明（V0.1.6）。 */
  'settings.get': { params: Empty; result: SettingsData }
  /** 设置窗口提交的改动，和 dsh 配置页走同一套校验和写入。 */
  'settings.update': { params: { patch: Partial<AppConfig> }; result: ConfigUpdateResult }
}

/** 小程序 → Host 的请求：要用 dsh 才能做的事。没有连着的 dsh 时小程序以 promptx/dsh/offline 失败。 */
export interface AgentRequests {
  'library.suggestMetadata': { params: { text: string }; result: { metadata: PromptMetadata | null } }
  'optimize.start': { params: { text: string }; result: { session: OptimizeSession } }
  'optimize.followup': { params: { text: string }; result: { session: OptimizeSession } }
  'optimize.retry': { params: { roundId: string }; result: { session: OptimizeSession } }
  'optimize.cancel': { params: Empty; result: { session: OptimizeSession | null } }
  'optimize.clear': { params: Empty; result: Empty }
  'optimize.state': { params: Empty; result: { session: OptimizeSession | null } }
  /** 打开 dsh 插件页里 PromptX 的配置页（设置窗口「关于」里的入口）。返回要用系统打开的地址（`dsh://open` 或 dsh 网页地址），没有则为 null。 */
  'host.openSettings': { params: Empty; result: { open: string | null; navigated: boolean } }
}

/** 小程序界面用到的全部请求。主进程按 AGENT_METHODS 决定交给自己还是转给 dsh。 */
export interface CompanionRequests extends DataRequests, AgentRequests {}

/** 小程序 → Host 的通知。 */
export interface CompanionNotifications {
  'status': CompanionStatus
  /** 设置变了（任何一处改的）。 */
  'settings': CompanionSettings
  /** 小程序马上断开，Host 据此决定要不要重新启动它。 */
  'bye': { reason: ByeReason }
  'smoke.report': SmokeReport
}

/** Host → 小程序的请求。 */
export interface HostRequests {
  'hello': { params: HelloParams; result: HelloResult }
  'auth': { params: { hostProof: string }; result: AuthResult }
  'ping': { params: Empty; result: Empty }
  /** 小程序回复前先把草稿写进文件，回复之后自己退出。 */
  'shutdown': { params: { reason: ShutdownReason }; result: Empty }
  /** 库里有没有这个标题（生成标题时去重）。 */
  'library.hasTitle': { params: { title: string }; result: { exists: boolean } }
  /** dsh 配置页提交的改动。 */
  'settings.update': { params: { patch: Partial<AppConfig> }; result: ConfigUpdateResult }
  'e2e.run': { params: E2eCommand; result: E2eResult }
}

/** Host → 小程序的通知。 */
export interface HostNotifications {
  'host.state': HostState
  /** settings：显示小窗并打开设置窗口（dsh 插件页的「打开 PromptX 设置」）。 */
  'window.command': { command: 'show' | 'hide' | 'toggle' | 'settings' }
  'optimize.event': OptimizeEvent
}

export type CompanionRequestMethod = keyof CompanionRequests
export type CompanionNotificationMethod = keyof CompanionNotifications
export type AgentRequestMethod = keyof AgentRequests
export type HostRequestMethod = keyof HostRequests
export type HostNotificationMethod = keyof HostNotifications

/** 要转给 dsh 的方法：主进程据此路由，其余请求在小程序自己的进程里处理。 */
export const AGENT_METHODS = [
  'library.suggestMetadata',
  'optimize.start', 'optimize.followup', 'optimize.retry', 'optimize.cancel', 'optimize.clear', 'optimize.state',
  'host.openSettings',
] as const satisfies readonly AgentRequestMethod[]

/** 方法表，供两端注册处理函数时核对（测试检查两端的注册与这里一致）。 */
export const COMPANION_REQUEST_METHODS = [
  'draft.load', 'draft.save',
  'entryDraft.load', 'entryDraft.save',
  'library.list', 'library.folders', 'library.createFolder', 'library.deleteFolder',
  'library.read', 'library.save', 'library.updateMeta', 'library.delete',
  'trash.list', 'trash.read', 'trash.restore',
  'settings.get', 'settings.update',
  ...AGENT_METHODS,
] as const satisfies readonly CompanionRequestMethod[]

export const COMPANION_NOTIFICATION_METHODS = [
  'status', 'settings', 'bye', 'smoke.report',
] as const satisfies readonly CompanionNotificationMethod[]

export const HOST_REQUEST_METHODS = [
  'hello', 'auth', 'ping', 'shutdown', 'library.hasTitle', 'settings.update', 'e2e.run',
] as const satisfies readonly HostRequestMethod[]

export const HOST_NOTIFICATION_METHODS = [
  'host.state', 'window.command', 'optimize.event',
] as const satisfies readonly HostNotificationMethod[]

/**
 * 渲染进程可以经主进程发出的请求（白名单）。
 * settings.* 不在这里：只有设置窗口能改配置，走它自己的 IPC 通道，由主进程转发（V0.1.6）。
 */
export const RENDERER_FORWARDED_METHODS = [
  'draft.load', 'draft.save',
  'library.list', 'library.folders', 'library.createFolder', 'library.deleteFolder',
  'library.read', 'library.suggestMetadata', 'library.save', 'library.updateMeta', 'library.delete',
  'trash.list', 'trash.read', 'trash.restore',
  'optimize.start', 'optimize.followup', 'optimize.retry', 'optimize.cancel', 'optimize.clear', 'optimize.state',
] as const satisfies readonly CompanionRequestMethod[]

export type RendererForwardedMethod = typeof RENDERER_FORWARDED_METHODS[number]

/** 请求超时（毫秒）。保存、读取大文件给得更长。 */
export const DEFAULT_REQUEST_TIMEOUT_MS = 15_000
export const LONG_REQUEST_TIMEOUT_MS = 30_000

/** 单帧上限。草稿 10 万字、单个库文件 2 MiB，JSON 转义后都远小于它。 */
export const MAX_FRAME_BYTES = 16 * 1024 * 1024
/** 认证完成之前的单帧上限。 */
export const PRE_AUTH_MAX_FRAME_BYTES = 64 * 1024
/** 连上之后这么久还没完成认证就断开，两端相同。 */
export const AUTH_TIMEOUT_MS = 5_000
/** 写给对方、它还没读走的数据超过这么多就断开这条连接：它卡住了，再写只会让本进程的内存一直涨。 */
export const MAX_PENDING_WRITE_BYTES = 8 * 1024 * 1024

/** JSON-RPC 错误码：标准码之外的项目码。 */
export const RPC_ERROR = {
  parseError: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internal: -32603,
  timeout: -32002,
  channelClosed: -32003,
  business: -32010,
} as const

/**
 * 启动参数（V0.1.10 design-spec 4.1），三种启动方式（Host、启动入口、开机自启）写法相同。Electron 和 Chromium 都忽略它们。
 * 第一个是 `<dsh 数据目录>/promptx`，也用来在进程列表里认出小程序（`pkill -f -- '--promptx-companion='`）。
 */
export const COMPANION_MARKER_ARG = '--promptx-companion'
export const COMPANION_MODE_ARG = '--promptx-mode'
export const COMPANION_LAUNCH_ARG = '--promptx-launch'

/** 小程序的退出码：界面进程 30 秒内第二次崩溃或卡死超过 10 秒。Host 据此报「小窗界面崩溃」（design-spec 5.4）。 */
export const RENDERER_FATAL_EXIT_CODE = 3

/**
 * 运行模式。冒烟测试和端到端测试的处理函数只在启动参数里写明时才启用；
 * 不从环境变量读，避免项目目录里的 .env 打开测试钩子（design-spec 9）。
 */
export type CompanionMode = 'normal' | 'smoke' | 'e2e'

/** 谁启动的小程序：launcher（用户打开启动入口）建好窗口后显示小窗，其余保持隐藏。 */
export type CompanionLaunch = 'host' | 'launcher' | 'autostart'
