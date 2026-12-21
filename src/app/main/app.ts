// 小程序主进程的组装：自己的数据（backend.ts）、和 dsh 的连接（host-server.ts）、窗口、全局快捷键、菜单栏图标、IPC、偏好、退出流程。
// 只依赖 platform.ts 的接口，Electron 的调用都在 electron-platform.ts；测试用假的平台对象驱动这里。
//
// 启动顺序（V0.1.10 design-spec 4.2）：
// 1. 先取单实例锁，拿不到就退出；拿到之前不读写草稿、设置和偏好，不开端点；
// 2. 读设置，开端点等 dsh 来连（没有 dsh 也照常往下走）；
// 3. app ready 后：macOS 设为 accessory、装「编辑」菜单、建好隐藏的窗口并加载界面（N-01：呼出时直接显示）、建菜单栏图标；
// 4. 登记全局快捷键，结果用 status 通知连着的 dsh。
// nativeTheme、系统语言、screen 这些接口在 app ready 之前不保证可用，所以在那之前 dsh 报来的外观只记下，等 ready 后再应用。
//
// 退出（V0.1.10 design-spec 4.7、审查 S07）：菜单栏的退出和重启、dsh 的 shutdown 请求、before-quit、信号都走同一个流程：
// 先让渲染进程把草稿写进文件（最多 1.5 秒），再清理、向所有 dsh 说明原因（bye）、释放锁，然后退出。

import type { AppBuild } from '../../local/app-build.ts'
import type { BridgeResult, ResolvedConfig, WindowBounds } from '../../shared/bridge.ts'
import { PromptxError, toErrorInfo } from '../../shared/errors.ts'
import { DEFAULT_WINDOW, type Rect } from '../../shared/layout.ts'
import {
  AGENT_METHODS,
  COMPANION_LAUNCH_ARG,
  LONG_REQUEST_TIMEOUT_MS,
  type AgentRequestMethod,
  type ByeReason,
  type CompanionMode,
  type CompanionRequestMethod,
  type CompanionRequests,
  type E2eCommand,
  type E2eResult,
  type RendererForwardedMethod,
  type SmokeReport,
} from '../../shared/protocol.ts'
import { RpcError } from '../../shared/rpc.ts'
import type { CompanionConfig, CompanionStatus, ErrorInfo, SettingsSection } from '../../shared/types.ts'
import { readToolbarShortcuts } from '../../shared/window-shortcuts.ts'
import { resolveConfig, resolveLocale, WINDOW_BACKGROUND, type Locale } from './appearance.ts'
import type { CompanionArgs, CompanionPaths } from './args.ts'
import { isAutostartEnabled, setAutostart } from './autostart.ts'
import { Backend } from './backend.ts'
import { ClipboardWriter } from './clipboard.ts'
import { EntryEditorManager } from './entry-editor.ts'
import { runE2eCommand, type CopyTiming, type E2eDeps, type RendererE2eRequest } from './e2e.ts'
import { FlushCoordinator } from './flush.ts'
import { HostServer } from './host-server.ts'
import { registerEntryEditorIpc, registerIpcHandlers, registerSettingsIpc, type E2eRendererResult, type ReadyInfo } from './ipc.ts'
import { errorCode, type CompanionLogger } from './logger.ts'
import { boundsForReset, boundsForShow, growToMinimum, minimumSize, resizeWidth, sameRect, toolbarSpan } from './placement.ts'
import type { CompanionPlatform, MainWindow, TrayHandle } from './platform.ts'
import { PrefsStore } from './prefs.ts'
import {
  RENDERER_CRASH_WINDOW_MS,
  RENDERER_FATAL_EXIT_CODE,
  RENDERER_UNRESPONSIVE_LIMIT_MS,
  RendererHealth,
} from './renderer-health.ts'
import { planSettingsOpen } from './settings.ts'
import { SettingsWindowManager } from './settings-window.ts'
import { LOCK_REFRESH_MS, ShortcutLocks } from './shortcut-lock.ts'
import { ShortcutManager } from './shortcut-manager.ts'
import { runTask, withTimeout } from './tasks.ts'
import { buildTrayModel, type TrayAction } from './tray-model.ts'
import { EventWaiters, ReplyWaiters } from './waiters.ts'
import { WindowController } from './window-controller.ts'

export interface CompanionTimings {
  /** 退出前等草稿写完的上限（Host 等 shutdown 回复最多 3 秒）。 */
  flushMs: number
  /** 收到 SIGTERM、SIGINT 时等草稿写完的上限：Host 发 SIGTERM 后 1 秒就会 SIGKILL。 */
  signalFlushMs: number
  /**
   * 快捷键锁的心跳间隔（审查 F2）：多久刷新一次自己持有的锁、看一次锁有没有被接管，被另一个 profile 占着时也按这个间隔
   * 看对方是否已经退出。超过 LOCK_REFRESH_MS 时按 LOCK_REFRESH_MS。
   */
  heldRetryMs: number
  /** 「设置」在网页模式下提示停留的时间。 */
  settingsToastMs: number
  /** 冒烟测试里等窗口显示、等快捷键检查完成的上限。 */
  smokeWaitMs: number
  /** 冒烟模式下界面一直没报告就绪时，最多等这么久也要把报告发出去，失败原因才看得出来。 */
  smokeReportMs: number
  /** 转发的请求耗时超过这个值时记日志。 */
  slowCallMs: number
  /** 渲染进程两次崩溃间隔在这之内就退出（design-spec 5.4：30 秒）。 */
  rendererCrashWindowMs: number
  /** 界面 unresponsive 超过这么久就退出（design-spec 5.4：10 秒）。 */
  rendererUnresponsiveMs: number
}

export const DEFAULT_TIMINGS: CompanionTimings = {
  flushMs: 1500,
  signalFlushMs: 400,
  heldRetryMs: 5000,
  settingsToastMs: 2000,
  smokeWaitMs: 5000,
  smokeReportMs: 30_000,
  slowCallMs: 1000,
  rendererCrashWindowMs: RENDERER_CRASH_WINDOW_MS,
  rendererUnresponsiveMs: RENDERER_UNRESPONSIVE_LIMIT_MS,
}

/** 读写大文件、扫描库的请求给更长的超时（protocol.ts LONG_REQUEST_TIMEOUT_MS）。 */
const LONG_METHODS: ReadonlySet<RendererForwardedMethod> = new Set([
  'library.list', 'library.folders', 'library.createFolder', 'library.deleteFolder',
  'library.read', 'library.suggestMetadata', 'library.save', 'library.updateMeta', 'library.delete',
  'trash.list', 'trash.read', 'trash.restore',
])

const AGENT_METHOD_SET: ReadonlySet<string> = new Set(AGENT_METHODS)

function isAgentMethod(method: CompanionRequestMethod): method is AgentRequestMethod {
  return AGENT_METHOD_SET.has(method)
}

/** 重启时沿用原来的参数，但保持隐藏：用户是从菜单栏点的「重启小窗」，不是打开启动入口。 */
export function relaunchArgs(argv: readonly string[]): string[] {
  return [...argv.slice(1).filter(arg => !arg.startsWith(`${COMPANION_LAUNCH_ARG}=`)), `${COMPANION_LAUNCH_ARG}=host`]
}

export interface CompanionAppOptions {
  platform: CompanionPlatform
  args: CompanionArgs
  paths: CompanionPaths
  build: AppBuild
  /** 正在运行的安装副本目录。 */
  appDir: string
  logger: CompanionLogger
  /** 取单实例锁（instance-lock.ts 的 acquireAppLocks）；拿不到时为 null。onLost：锁被另一个小程序接管了。 */
  acquireLocks: (onLost: () => void) => Promise<{ release(): Promise<void> } | null>
  /** 用户主目录（开机自启的 plist 放在里面），测试时替换。 */
  home?: string
  timings?: Partial<CompanionTimings>
}

type WindowEvent = 'show' | 'hide' | 'focus'

/**
 * 冒烟报告。closeHides 是在协议的 SmokeReport 之外多报的一项（审查 TC-11）：向窗口发 close（等同 Alt+F4），
 * 窗口应当只隐藏、不销毁，进程也不退出。冒烟测试在进程外面，没法直接让窗口关闭，只能由小程序自己做这一步。
 */
export type CompanionSmokeReport = SmokeReport & { closeHides: boolean }

function errorInfoOf(error: unknown): ErrorInfo {
  if (error instanceof RpcError) return error.info
  return toErrorInfo(error)
}

export class CompanionApp {
  readonly #platform: CompanionPlatform
  readonly #args: CompanionArgs
  readonly #acquireLocks: CompanionAppOptions['acquireLocks']
  readonly #home: string | undefined
  readonly #logger: CompanionLogger
  readonly #timings: CompanionTimings
  readonly #backend: Backend
  readonly #server: HostServer
  readonly #prefs: PrefsStore
  readonly #shortcuts: ShortcutManager
  readonly #flush: FlushCoordinator
  readonly #health: RendererHealth
  readonly #clipboard: ClipboardWriter
  readonly #e2eReplies = new ReplyWaiters<E2eRendererResult>()
  readonly #events = new EventWaiters<WindowEvent>()

  #startedAt = 0
  #locks: { release(): Promise<void> } | null = null
  #config: CompanionConfig | null = null
  #resolved: ResolvedConfig | null = null
  #window: MainWindow | null = null
  #controller: WindowController | null = null
  #entryEditor: EntryEditorManager | null = null
  #settingsWindow: SettingsWindowManager | null = null
  #tray: TrayHandle | null = null
  #booted = false
  #rendererReady = false
  #readyInfo: ReadyInfo | null = null
  #smokeStarted = false
  #requestedMinWidth = 0
  #pendingCommand: 'show' | 'hide' | 'toggle' | 'settings' | null = null
  #lastStatus: string | null = null
  /** 界面进程崩溃后正在重新加载：随 status 报给 Host（design-spec 5.4，审查 CR-03）；界面重新就绪后清掉。 */
  #rendererError: ErrorInfo | null = null
  #copyTiming: CopyTiming = { requestedAt: null, verifiedAt: null, hiddenAt: null }
  #visibilityEpoch = 0
  #hideTimer: ReturnType<typeof setTimeout> | null = null
  #trayTimer: ReturnType<typeof setTimeout> | null = null
  #smokeTimer: ReturnType<typeof setTimeout> | null = null
  #heldTimer: ReturnType<typeof setInterval> | null = null
  #exitFlush: Promise<void> | null = null
  #quitting = false
  #finalized = false

  constructor(options: CompanionAppOptions) {
    this.#platform = options.platform
    this.#args = options.args
    this.#acquireLocks = options.acquireLocks
    this.#home = options.home
    this.#logger = options.logger
    this.#timings = { ...DEFAULT_TIMINGS, ...options.timings }
    this.#backend = new Backend({
      root: options.args.root,
      version: options.build.version,
      electronVersion: options.platform.electronVersion,
      locale: () => this.#locale(),
      logger: options.logger,
      onSettings: (settings, libraryChanged) => {
        if (libraryChanged) this.#window?.send('library.changed', { libraryDir: settings.effectiveLibraryDir })
        this.#server.broadcast('settings', settings)
        this.#applyConfig()
      },
    })
    this.#server = new HostServer({
      root: options.args.root,
      build: options.build,
      appDir: options.appDir,
      electron: options.platform.electronVersion,
      logger: options.logger,
      getSettings: () => this.#backend.settings,
      handlers: {
        'shutdown': async ({ reason }) => {
          await this.#beginExit(`host-${reason}`, this.#timings.flushMs)
          // 回复是在这个函数返回之后才写出去的：排到下一轮再退出，HostServer.stop 会等已写出的帧送完。
          setTimeout(() => {
            runTask(this.#logger, 'exit-after-reply', () => this.#exitNow(0, reason))
          }, 0)
          return {}
        },
        'library.hasTitle': async ({ title }) => ({ exists: await this.#backend.hasTitle(title) }),
        'settings.update': params => this.#backend.request('settings.update', params),
        'e2e.run': command => this.#runE2e(command),
      },
      onDshChange: () => {
        this.#applyConfig()
      },
      onHostState: (state) => {
        this.#backend.setDsh(state)
        this.#applyConfig()
      },
      onWindowCommand: (params: unknown) => {
        this.#windowCommand(typeof params === 'object' && params !== null ? (params as Record<string, unknown>).command : undefined)
      },
      onOptimizeEvent: (event) => {
        this.#window?.send('optimize.event', event)
      },
      pid: options.platform.pid,
    })
    this.#prefs = new PrefsStore({ file: options.paths.prefs, logger: options.logger, pid: options.platform.pid })
    const locks = new ShortcutLocks({
      dir: options.paths.locksDir,
      pid: options.platform.pid,
      // 一个数据目录只有一个小程序，锁里不用再记是哪个 profile；V0.1.9 的小程序还会读这一项来显示。
      profile: 'shared',
      isAlive: pid => options.platform.isProcessAlive(pid),
      onProblem: (code) => {
        this.#logger.warn('shortcut.lock-problem', { code })
      },
      // 心跳的确认期按单调时钟算（审查 F2）：系统睡眠时不走，睡醒后持有者来得及先刷新。
      now: () => options.platform.now(),
    })
    this.#shortcuts = new ShortcutManager({
      platform: options.platform.platform,
      backend: options.platform.shortcuts,
      locks,
      ...(options.platform.readSystemHotkeys === undefined ? {} : { readSystemHotkeys: options.platform.readSystemHotkeys }),
      locale: () => this.#locale(),
      onTrigger: () => {
        // 设置窗口正在录制快捷键：系统先拦下了这次按键，把它当成录到的组合，不切换小窗（V0.1.6 design-spec 3.2）。
        const settings = this.#settingsWindow
        if (settings?.recording === true) {
          settings.shortcutPressed(this.#shortcuts.status()?.accelerator ?? '')
          return
        }
        this.#controller?.toggle('shortcut')
      },
      onStatus: () => {
        this.#scheduleTrayUpdate()
        this.#reportStatus()
        this.#settingsWindow?.publish()
      },
      logger: options.logger,
      now: () => options.platform.now(),
    })
    this.#flush = new FlushCoordinator({
      send: (id) => {
        if (this.#window === null || !this.#rendererReady) return false
        this.#window.send('flush', { id })
        return true
      },
    })
    this.#health = new RendererHealth({
      now: () => options.platform.now(),
      crashWindowMs: this.#timings.rendererCrashWindowMs,
      unresponsiveLimitMs: this.#timings.rendererUnresponsiveMs,
      onFatal: (reason) => {
        this.#logger.error('renderer.fatal', { reason })
        runTask(this.#logger, 'renderer-fatal-exit', () => this.shutdown(`renderer-${reason}`, RENDERER_FATAL_EXIT_CODE, null, null))
      },
    })
    this.#clipboard = new ClipboardWriter(options.platform.clipboard)
  }

  /** 当前生效的配置（测试和诊断用）。 */
  get config(): ResolvedConfig | null {
    return this.#resolved
  }

  get mode(): CompanionMode {
    return this.#args.mode
  }

  start(): void {
    this.#startedAt = this.#platform.now()
    // 用户打开启动入口：窗口还没建好时先记下，建好后显示。
    if (this.#args.launch === 'launcher') this.#windowCommand('show')
    this.#platform.onActivate(() => {
      this.#windowCommand('show')
    })
    this.#platform.onSecondInstance((argv) => {
      // dsh 和开机自启启动的第二个实例不该让小窗弹出来。
      if (argv.includes(`${COMPANION_LAUNCH_ARG}=launcher`)) this.#windowCommand('show')
    })
    registerIpcHandlers(this.#platform.ipc, {
      isTrusted: sender => this.#window?.isSender(sender) ?? false,
      onRejected: (channel, why) => {
        this.#logger.warn('ipc.rejected', { channel, why })
      },
      handlers: {
        call: (method, params) => this.#forward(method, params),
        getConfig: () => this.#resolved,
        hide: () => {
          this.#controller?.hide('renderer')
        },
        copyAndHide: text => this.#copy(text, true),
        copyText: text => this.#copy(text, false),
        getBounds: () => this.#windowBounds(),
        setWidth: (width, anchor) => this.#setWidth(width, anchor),
        openSettings: section => this.#openSettingsWindow(section),
        getPrefs: () => this.#prefs.get(),
        ready: (info) => {
          this.#onRendererReady(info)
        },
        flushed: (id) => {
          this.#flush.flushed(id)
        },
        e2eDone: (id, result) => {
          this.#e2eReplies.resolve(id, result)
        },
        setMinWidth: (width) => {
          this.#requestedMinWidth = width
          this.#applyMinimumSize()
        },
        setPrefs: (patch) => {
          this.#prefs.set(patch)
        },
      },
    })
    registerEntryEditorIpc(this.#platform.ipc, sender => this.#window?.isSender(sender) ?? false, () => this.#entryEditor)
    registerSettingsIpc(this.#platform.ipc, () => this.#settingsWindow)
    this.#platform.onBeforeQuit((prevent) => {
      // 系统注销、关机时 Electron 走 before-quit：先拦下来写完草稿，再自己退出（app.exit 不再触发 before-quit）。
      // 已经在退出时也要拦：放行的话 Electron 接着就关窗、退出，后面的 bye 和释放锁都不会执行。每一步都有上限，不会一直挡住注销。
      prevent()
      runTask(this.#logger, 'before-quit', () => this.shutdown('before-quit', 0, this.#timings.flushMs))
    })
    runTask(this.#logger, 'start', () => this.#start())
  }

  async #start(): Promise<void> {
    try {
      const locks = await this.#acquireLocks(() => {
        this.#lockLost()
      })
      if (locks === null) {
        // 已经有一个在运行（要显示小窗的意图由 second-instance 转给了它）。用 0 退出，Host 据此知道不是崩溃。
        this.#finalized = true
        this.#logger.info('start.already-running')
        this.#platform.exit(0)
        return
      }
      if (this.#exiting()) {
        await locks.release()
        return
      }
      this.#locks = locks
      this.#backend.load()
      this.#prefs.load()
      this.#prefs.restoreWithoutSession()
      this.#applyConfig()
      // 端点开不出来时照常运行：不靠 dsh 的功能都能用。
      runTask(this.#logger, 'host-server', this.#server.start())
      if (this.#args.mode === 'smoke') {
        // 界面迟迟不报告就绪时也要发出报告，冒烟测试才能看到是哪一步没做到，而不是只等到超时。
        this.#smokeTimer = setTimeout(() => {
          this.#smokeTimer = null
          this.#startSmoke(null)
        }, this.#timings.smokeReportMs)
      }
      await this.#platform.whenReady()
      this.#boot()
    } catch (error) {
      this.#logger.error('start.failed', { error: errorCode(error) })
      await this.shutdown('start-failed', 1, null, null)
    }
  }

  /**
   * 退出：先写完草稿（flushMs 为 null 时不等界面），再清理并退出。多条退出路径同时到达时只执行一次。
   * bye 是告诉 dsh 的原因；null 表示意外退出，由 dsh 按重启策略再启动一个。
   */
  async shutdown(reason: string, code: number, flushMs: number | null, bye: ByeReason | null = 'shutdown', relaunch = false): Promise<void> {
    await this.#beginExit(reason, flushMs)
    await this.#exitNow(code, bye, relaunch)
  }

  /** 主进程出现未捕获的异常：状态已经不可信，不等界面和 dsh，把已经收到的草稿写掉就退出，交给 dsh 重启（没有 dsh 时由用户再打开）。 */
  crash(code = 1): void {
    if (this.#finalized) return
    this.#finalized = true
    this.#quitting = true
    this.#logger.error('main.crash', { code })
    this.#entryEditor?.flushForSyncExit()
    this.#backend.flushDraftsSync()
    this.#cleanup()
    // 不等它：发现文件和口令在返回之前就已经删掉。锁文件留给下一个小程序按「进程不在了」接管。
    runTask(this.#logger, 'host-server-stop', this.#server.stop(null))
    this.#platform.exit(code)
  }

  /** 锁被另一个小程序接管了：本进程卡住了很久。草稿和设置已经归它写，这里什么都不再写，直接退出。 */
  #lockLost(): void {
    if (this.#finalized) return
    this.#finalized = true
    this.#quitting = true
    this.#logger.error('app-lock.lost')
    this.#prefs.dispose()
    this.#cleanup(false)
    runTask(this.#logger, 'host-server-stop', this.#server.stop(null))
    this.#platform.exit(1)
  }

  // ───────────────────────────── Host ─────────────────────────────

  /** 端到端测试命令，只在启动参数里写明 e2e 模式时执行（design-spec 9）。 */
  async #runE2e(command: E2eCommand): Promise<E2eResult> {
    if (this.#args.mode !== 'e2e') throw new PromptxError('promptx/internal', 'e2e disabled')
    if (command.action === 'host-read') {
      const started = this.#platform.now()
      await this.#backend.request('library.read', { relPath: command.relPath })
      return { ok: true, data: { ms: Math.round(this.#platform.now() - started) } }
    }
    if (command.action === 'edit-entry') {
      const editor = this.#entryEditor
      if (editor === null) return { ok: false, data: { windowCreated: false } }
      const reusingWindow = editor.windowCreated
      this.#controller?.show('e2e-entry')
      const opened = await editor.open(command.relPath)
      if (!opened.ok) return { ok: false, data: {}, error: opened.error }
      const deadline = this.#platform.now() + 3000
      while (!reusingWindow && !editor.stateRequested && this.#platform.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 10))
      }
      const stateRequested = editor.stateRequested
      // 首次加载由子窗请求文档。复用子窗时由主进程推送新文档，再用渲染进程回传确认。
      await new Promise(resolve => setTimeout(resolve, 100))
      const { metadata, folder } = command
      editor.sendE2eText(command.text, metadata, folder)
      const textDeadline = this.#platform.now() + 3000
      let echoed = editor.getState()
      const rendererMatches = () => echoed.ok && echoed.value.text === command.text
        && (folder === undefined || echoed.value.metadata.folder === folder) && (
        metadata === undefined || (echoed.value.metadata.title === metadata.title && echoed.value.metadata.tags === metadata.tags.join(', '))
      )
      while (!rendererMatches() && this.#platform.now() < textDeadline) {
        await new Promise(resolve => setTimeout(resolve, 10))
        echoed = editor.getState()
      }
      if (!rendererMatches()) return { ok: false, data: { stateRequested, rendererEchoed: false } }
      const saved = await editor.save()
      const snapshot = editor.getState()
      const metadataMatches = metadata === undefined || (snapshot.ok && snapshot.value.binding.title === metadata.title &&
        snapshot.value.metadata.savedTags.length === metadata.tags.length &&
        metadata.tags.every((tag, index) => tag === snapshot.value.metadata.savedTags[index]))
      const name = command.relPath.split('/').at(-1)
      const expectedPath = folder === undefined ? command.relPath : folder === '' ? name : `${folder}/${name}`
      const result = {
        ok: saved.ok && (reusingWindow || stateRequested) && metadataMatches
          && snapshot.ok && snapshot.value.binding.relPath === expectedPath,
        data: {
          windowCreated: editor.windowCreated, stateRequested,
          rendererEchoed: true,
          targetRelPath: snapshot.ok ? snapshot.value.binding.relPath : null,
          savedBodyMatches: snapshot.ok && snapshot.value.binding.savedBody === command.text,
          metadataMatches,
        },
      }
      if (saved.ok) await editor.close()
      return result
    }
    if (command.action === 'settings') return this.#e2eSettings()
    return runE2eCommand(command, this.#e2eDeps())
  }

  /** 按方法把请求交给自己的数据层，或者转给连着的 dsh（没有时以 promptx/dsh/offline 失败）。 */
  #request<M extends CompanionRequestMethod>(
    method: M, params: CompanionRequests[M]['params'], options: { timeoutMs?: number } = {},
  ): Promise<CompanionRequests[M]['result']> {
    if (isAgentMethod(method)) return this.#server.request(method, params as never, options)
    return this.#backend.request(method, params as never, options)
  }

  #companionConfig(): CompanionConfig {
    const { config, effectiveLibraryDir } = this.#backend.settings
    const { locale, theme } = this.#backend.dsh
    return {
      globalShortcut: config.globalShortcut,
      windowShortcuts: readToolbarShortcuts(field => config[field]),
      hideOnBlur: config.hideOnBlur,
      confirmDelete: config.confirmDelete,
      convertMiddleDot: config.convertMiddleDot,
      convertYen: config.convertYen,
      locale,
      theme,
      libraryDir: effectiveLibraryDir,
      dsh: this.#server.dsh,
    }
  }

  /** 设置、dsh 的外观或者连着的 dsh 变了：重新算一遍小窗用的配置。 */
  #applyConfig(): void {
    const config = this.#companionConfig()
    this.#config = config
    // 任何字段有变化（包括设置窗口刚写入的）：设置窗口重新取一次完整的配置。
    if (this.#settingsWindow !== null) runTask(this.#logger, 'settings-config', this.#settingsWindow.refresh())
    // app ready 之前只记下来，#boot 里再应用。
    if (!this.#booted || this.#finalized) return
    this.#applyThemeSource(config.theme)
    this.#refreshAppearance()
    this.#shortcuts.apply(config.globalShortcut)
  }

  /**
   * nativeTheme.themeSource 跟着 dsh 的明暗走：原生控件（菜单栏菜单、滚动条）和渲染进程里的 prefers-color-scheme
   * 都随之一致。只用于外观，解析明暗时 system 仍然看系统设置。
   */
  #applyThemeSource(theme: CompanionConfig['theme']): void {
    try {
      this.#platform.setThemeSource(theme)
    } catch (error) {
      this.#logger.warn('theme.source-failed', { error: errorCode(error) })
    }
  }

  /** 配置或系统外观变了：重新解析语言和明暗，有变化才推给渲染进程。 */
  #refreshAppearance(): void {
    if (this.#config === null) return
    const next = resolveConfig(this.#config, { languages: this.#platform.preferredLanguages(), dark: this.#platform.systemDark() })
    const previous = this.#resolved
    if (previous !== null && JSON.stringify(previous) === JSON.stringify(next)) return
    this.#resolved = next
    this.#entryEditor?.applyConfig()
    this.#settingsWindow?.publish()
    this.#window?.send('config', next)
    this.#window?.setBackgroundColor(WINDOW_BACKGROUND[next.resolvedTheme])
    if (previous?.resolvedLocale !== next.resolvedLocale) {
      this.#shortcuts.refreshLocale()
      this.#scheduleTrayUpdate()
      // Host 按小窗的语言选优化默认指令（审查 F5）。
      this.#reportStatus()
    }
  }

  #locale(): Locale {
    return this.#resolved?.resolvedLocale ?? resolveLocale(null, this.#platform.preferredLanguages())
  }

  #windowCommand(command: unknown): void {
    if (command !== 'show' && command !== 'hide' && command !== 'toggle' && command !== 'settings') return
    const controller = this.#controller
    if (controller === null) {
      // 窗口还没建好：记下最后一条，建好后执行。
      this.#pendingCommand = command
      return
    }
    // dsh 插件页的「打开 PromptX 设置」：和菜单栏「设置…」一样，先显示小窗再打开设置窗口。
    if (command === 'settings') {
      controller.show('host-settings')
      this.#openSettingsWindow()
      return
    }
    // 保留 Host toggle 命令的语义：可见但失焦时把焦点交回小窗。
    if (command === 'show') controller.show('host')
    else if (command === 'hide' || controller.focused || this.#entryEditor?.focused === true || this.#settingsWindow?.focused === true) controller.hide('host')
    else controller.show('host')
  }

  /**
   * 状态有变化才通知 dsh（快捷键、托盘、可见性、语言、界面崩溃）；之后连上的 dsh 由 HostServer 补发最近一次的。
   * app ready 之前还没有托盘和快捷键，系统语言也不保证读得到，#boot 末尾会报第一次。
   */
  #reportStatus(): void {
    if (!this.#booted || this.#finalized) return
    const status: CompanionStatus = {
      shortcut: this.#shortcuts.status(),
      tray: this.#tray !== null,
      visible: this.#window?.isVisible() ?? false,
      locale: this.#locale(),
      rendererError: this.#rendererError,
    }
    const key = JSON.stringify(status)
    if (key === this.#lastStatus) return
    this.#lastStatus = key
    this.#server.broadcast('status', status)
  }

  // ───────────────────────────── 窗口 ─────────────────────────────

  #boot(): void {
    if (this.#exiting()) return
    this.#platform.onSignal((signal) => {
      runTask(this.#logger, 'signal', () => this.shutdown(`signal-${signal}`, 0, this.#timings.signalFlushMs))
    })
    this.#platform.onThemeUpdated(() => {
      this.#refreshAppearance()
    })
    // 这两步失败只影响 Dock 图标和 ⌘C/⌘V 菜单，不值得为它退出。
    try {
      this.#platform.becomeAccessory()
    } catch (error) {
      this.#logger.warn('boot.accessory-failed', { error: errorCode(error) })
    }
    try {
      this.#platform.installEditMenu()
    } catch (error) {
      this.#logger.warn('boot.menu-failed', { error: errorCode(error) })
    }
    if (this.#config !== null) {
      this.#applyThemeSource(this.#config.theme)
      this.#refreshAppearance()
    }
    try {
      const saved = this.#prefs.get().window
      const theme = this.#resolved?.resolvedTheme ?? (this.#platform.systemDark() ? 'dark' : 'light')
      const window = this.#platform.createWindow({
        width: saved?.width ?? DEFAULT_WINDOW.width,
        height: saved?.height ?? DEFAULT_WINDOW.height,
        backgroundColor: WINDOW_BACKGROUND[theme],
      })
      this.#window = window
      this.#entryEditor = new EntryEditorManager({
        platform: this.#platform,
        parent: window,
        config: () => this.#resolved,
        request: (method, params) => this.#request(method, params),
        changed: (libraryDir) => { window.send('library.entriesChanged', { libraryDir }) },
        logger: this.#logger,
      })
      runTask(this.#logger, 'entry-editor-initialize', () => this.#entryEditor?.initialize() ?? Promise.resolve())
      this.#settingsWindow = new SettingsWindowManager({
        platform: this.#platform,
        parent: window,
        config: () => this.#resolved,
        shortcut: () => this.#shortcuts.status(),
        request: (method, params) => this.#request(method, params),
        openInDsh: () => this.#openInDsh(),
        autostart: {
          state: () => {
            const supported = this.#platform.platform === 'darwin'
            return { supported, enabled: supported && isAutostartEnabled(this.#autostartOptions()) }
          },
          set: (enabled) => {
            if (this.#platform.platform !== 'darwin') throw new PromptxError('promptx/settings/unavailable')
            setAutostart(enabled, this.#autostartOptions())
          },
        },
        logger: this.#logger,
      })
      this.#controller = new WindowController({
        platform: this.#platform.platform,
        window,
        app: {
          show: () => {
            this.#platform.appShow()
          },
          hide: () => {
            this.#platform.appHide()
          },
          focusSteal: () => {
            this.#platform.appFocusSteal()
          },
        },
        beforeShow: () => {
          this.#placeForShow()
        },
        onShown: (reason) => {
          // 语言跟随系统时，系统语言改了没有事件可听；需求 S-03 要求最晚在下次呼出时更新，所以每次呼出顺手核对一次
          // （一次原生调用加一次比较，没变化时什么都不发）。
          this.#refreshAppearance()
          this.#onVisibility('window.shown', reason)
          this.#entryEditor?.show()
        },
        onHidden: (reason) => {
          this.#entryEditor?.hide()
          this.#settingsWindow?.hide()
          this.#copyTiming = { ...this.#copyTiming, hiddenAt: this.#platform.now() }
          this.#onVisibility('window.hidden', reason)
        },
        logger: this.#logger,
      })
      this.#wireWindow(window)
    } catch (error) {
      // 没有窗口小程序就没有用处：退出码非零，交给 dsh 的重启策略。
      this.#logger.error('boot.window-failed', { error: errorCode(error) })
      runTask(this.#logger, 'boot-failed-exit', () => this.shutdown('boot-failed', 1, null, null))
      return
    }
    try {
      this.#tray = this.#platform.createTray((action) => {
        this.#trayAction(action)
      })
    } catch (error) {
      // 托盘建不出来只记日志：快捷键照常可用，配置页的「显示小窗」是替代入口（F-05）。
      this.#logger.warn('tray.failed', { error: errorCode(error) })
      this.#tray = null
    }
    this.#booted = true
    this.#logger.info('boot.done', { ms: this.#platform.now() - this.#startedAt, tray: this.#tray !== null })
    if (this.#config !== null) this.#shortcuts.apply(this.#config.globalShortcut)
    // 快捷键锁的心跳和「被别的 profile 占着时等它退出」共用这个计时器（审查 F2）。间隔不超过锁的刷新上限，
    // 否则别的 PromptX 会把还活着的这一个当成死锁接管。unref：不靠它让进程留着（退出由 #exitNow 清掉它）。
    this.#heldTimer = setInterval(() => {
      this.#shortcuts.heartbeat()
    }, Math.min(this.#timings.heldRetryMs, LOCK_REFRESH_MS))
    this.#heldTimer.unref()
    this.#updateTray()
    this.#reportStatus()
    if (this.#pendingCommand !== null) {
      const command = this.#pendingCommand
      this.#pendingCommand = null
      this.#windowCommand(command)
    }
    this.#maybeStartSmoke()
  }

  #wireWindow(window: MainWindow): void {
    window.on('show', () => {
      this.#events.emit('show')
      this.#scheduleTrayUpdate()
      this.#reportStatus()
    })
    window.on('hide', () => {
      this.#events.emit('hide')
      this.#scheduleTrayUpdate()
      this.#reportStatus()
    })
    window.on('focus', () => {
      this.#events.emit('focus')
    })
    // 只记录用户在可见窗口上的拖动和缩放；隐藏时程序摆放的位置由摆放的地方自己记。
    // 否则窗口刚建好时的默认位置也会被记下来，第一次显示就不会出现在鼠标所在的屏幕上了。
    const saveBounds = (): void => {
      if (window.isVisible()) this.#prefs.setWindow(window.getBounds())
    }
    window.on('moved', saveBounds)
    window.on('resized', saveBounds)
    window.on('unresponsive', () => {
      this.#logger.warn('renderer.unresponsive')
      this.#health.unresponsive()
    })
    window.on('responsive', () => {
      this.#health.responsive()
    })
    window.onClose((prevent) => {
      // 系统发起的关闭（Windows 的 Alt+F4、Linux 窗口管理器的关闭键）只隐藏，不退出（审查 TC-11）。
      if (this.#quitting) return
      prevent()
      this.#controller?.hide('close')
    })
    window.onRendererGone((reason) => {
      // 退出过程中 Electron 会自己结束渲染进程，这时不能当成崩溃去重新加载（会让退出前的草稿写回等到超时）。
      if (this.#quitting) {
        this.#rendererReady = false
        return
      }
      const decision = this.#health.gone(reason)
      this.#logger.warn('renderer.gone', { reason, decision })
      if (decision !== 'reload') return
      // 重新加载期间界面没有草稿：flush 跳过，等界面重新报告就绪（草稿重新读回之前编辑区不可编辑，由界面保证）。
      this.#rendererReady = false
      this.#rendererError = { code: 'promptx/companion/renderer-gone', detail: reason }
      this.#reportStatus()
      this.#scheduleTrayUpdate()
      window.reload()
    })
  }

  #onVisibility(event: 'window.shown' | 'window.hidden', reason: string): void {
    this.#visibilityEpoch++
    this.#cancelDelayedHide()
    this.#window?.send(event, {})
    this.#logger.info(event, { reason })
    this.#scheduleTrayUpdate()
    this.#reportStatus()
  }

  /** 从隐藏变为显示之前：放到可见位置。 */
  #placeForShow(): void {
    const prefs = this.#prefs.get()
    const target = boundsForShow(prefs.window, this.#platform.displays(), this.#platform.cursorWorkArea(), toolbarSpan(prefs))
    this.#applyBounds(target)
  }

  /** 按目标位置所在屏幕设最小尺寸，再放到目标位置并记下。 */
  #applyBounds(target: Rect): void {
    const window = this.#window
    if (window === null) return
    const workArea = this.#platform.workAreaFor(target)
    const minimum = minimumSize(this.#requestedMinWidth, workArea)
    window.setMinimumSize(minimum.width, minimum.height)
    const next = growToMinimum(target, minimum, workArea)
    if (!sameRect(next, window.getBounds())) window.setBounds(next)
    this.#prefs.setWindow(next)
  }

  /** 渲染进程按打开的栏位请求最小宽度（5.7，审查 COV-13）：按所在屏幕收紧，窗口比它窄时随之加宽。 */
  #applyMinimumSize(): void {
    const window = this.#window
    if (window === null) return
    const bounds = window.getBounds()
    const workArea = this.#platform.workAreaFor(bounds)
    const minimum = minimumSize(this.#requestedMinWidth, workArea)
    window.setMinimumSize(minimum.width, minimum.height)
    const next = growToMinimum(bounds, minimum, workArea)
    if (sameRect(next, bounds)) return
    window.setBounds(next)
    this.#prefs.setWindow(next)
  }

  #windowBounds(): WindowBounds {
    const window = this.#window
    if (window === null) throw new PromptxError('promptx/internal', 'window not ready')
    const bounds = window.getBounds()
    return { ...bounds, workArea: this.#platform.workAreaFor(bounds) }
  }

  #setWidth(width: number, anchor: 'left' | 'right'): WindowBounds {
    const window = this.#window
    if (window === null) throw new PromptxError('promptx/internal', 'window not ready')
    const bounds = window.getBounds()
    const workArea = this.#platform.workAreaFor(bounds)
    const next = resizeWidth(bounds, width, anchor, workArea, minimumSize(this.#requestedMinWidth, workArea).width)
    if (!sameRect(next, bounds)) window.setBounds(next)
    this.#prefs.setWindow(next)
    return { ...window.getBounds(), workArea }
  }

  #cancelDelayedHide(): void {
    if (this.#hideTimer !== null) clearTimeout(this.#hideTimer)
    this.#hideTimer = null
  }

  /** 网页模式的「设置」：提示停留一会儿再隐藏；期间小窗被隐藏或重新呼出过就不再隐藏。 */
  #hideLater(ms: number): void {
    this.#cancelDelayedHide()
    const epoch = this.#visibilityEpoch
    this.#hideTimer = setTimeout(() => {
      this.#hideTimer = null
      if (epoch === this.#visibilityEpoch) this.#controller?.hide('settings')
    }, ms)
  }

  #onRendererReady(info: ReadyInfo): void {
    this.#rendererReady = true
    this.#readyInfo = info
    this.#health.recovered()
    if (this.#rendererError !== null) {
      this.#rendererError = null
      this.#reportStatus()
    }
    this.#logger.info('renderer.ready', {
      editorMounted: info.editorMounted,
      draftLoaded: info.draftLoaded,
      ms: this.#platform.now() - this.#startedAt,
    })
    this.#scheduleTrayUpdate()
    this.#maybeStartSmoke()
  }

  // ───────────────────────────── 渲染进程的请求 ─────────────────────────────

  async #forward(method: RendererForwardedMethod, params: Record<string, unknown>): Promise<BridgeResult<unknown>> {
    const started = this.#platform.now()
    try {
      // 方法名已经核对过在白名单里；参数的具体形状由处理请求的那一端校验，这里不重复一遍协议表的类型检查。
      const value = await this.#request(method, params as never, LONG_METHODS.has(method) ? { timeoutMs: LONG_REQUEST_TIMEOUT_MS } : {})
      const ms = this.#platform.now() - started
      if (ms >= this.#timings.slowCallMs) this.#logger.info('call.slow', { method, ms })
      return { ok: true, value }
    } catch (error) {
      const info = errorInfoOf(error)
      this.#logger.warn('call.failed', { method, code: info.code, ms: this.#platform.now() - started })
      return { ok: false, error: info }
    }
  }

  /**
   * 写剪贴板并读回核对（F-03、审查 COV-09）。只有剪贴板写入要等；草稿保存由渲染进程同时发出，这里不等
   * （需求 4.1：保存失败时复制照常完成）。hide 为 true 时核对通过才隐藏，写入失败时小窗留着，渲染进程提示原因。
   */
  async #copy(text: string, hide: boolean): Promise<BridgeResult<null>> {
    const started = this.#platform.now()
    if (hide) this.#copyTiming = { requestedAt: started, verifiedAt: null, hiddenAt: this.#copyTiming.hiddenAt }
    const result = await this.#clipboard.write(text)
    if (!result.ok) {
      this.#logger.warn('clipboard.failed', { code: result.error.code, hide })
      return result
    }
    if (hide) {
      this.#copyTiming = { ...this.#copyTiming, verifiedAt: this.#platform.now() }
      this.#controller?.hide('copy')
    }
    this.#logger.info('clipboard.copied', { hide, ms: this.#platform.now() - started })
    return result
  }

  /** 打开设置窗口（V0.1.6）：工具栏齿轮、「打开设置」快捷键、库侧栏、菜单栏都走这里，不再唤起 dsh。 */
  #openSettingsWindow(section?: SettingsSection): BridgeResult<null> {
    const settings = this.#settingsWindow
    if (settings === null) return { ok: false, error: { code: 'promptx/internal', detail: 'window not ready' } }
    const result = settings.open(section)
    this.#logger.info('settings.window-opened', { section: section ?? null, ok: result.ok })
    return result
  }

  /**
   * 设置窗口「关于」里的「在 DeepSeek Harness 中打开」：V0.1.5 以前的设置流程。Host 记下一次 navigate 请求，
   * 返回要用系统打开的地址（桌面版 dsh://open，dsh web 没有页面在线时是带口令的网页地址），小窗随后隐藏。
   */
  async #openInDsh(): Promise<BridgeResult<{ navigated: boolean }>> {
    let result: { open: string | null; navigated: boolean }
    try {
      result = await this.#request('host.openSettings', {})
    } catch (error) {
      const info = errorInfoOf(error)
      this.#logger.warn('settings.dsh-failed', { code: info.code })
      return { ok: false, error: info }
    }
    const plan = planSettingsOpen(result, 'window')
    if (plan.error !== null) {
      this.#logger.warn('settings.dsh-failed', { code: plan.error.code })
      return { ok: false, error: plan.error }
    }
    if (plan.openUrl !== null) {
      try {
        // 地址可能带口令（dsh web），只交给系统打开，不写日志。
        await this.#platform.openExternal(plan.openUrl)
      } catch (error) {
        this.#logger.warn('settings.dsh-open-failed', { error: errorCode(error) })
        return { ok: false, error: { code: 'promptx/settings/unavailable' } }
      }
    }
    this.#logger.info('settings.dsh-opened', { hide: plan.hide, navigated: result.navigated })
    if (plan.hide === 'now') this.#controller?.hide('settings')
    else if (plan.hide === 'delayed') this.#hideLater(this.#timings.settingsToastMs)
    return { ok: true, value: { navigated: result.navigated } }
  }

  // ───────────────────────────── 菜单栏图标 ─────────────────────────────

  #trayAction(action: TrayAction): void {
    const controller = this.#controller
    switch (action) {
      case 'toggle':
        controller?.toggle('tray')
        return
      case 'reset-position':
        this.#applyBounds(boundsForReset(this.#platform.primaryWorkArea()))
        this.#logger.info('window.reset-position')
        return
      case 'settings':
        // 小窗隐藏时先把它显示出来：设置窗口是它的子窗口，改动的效果也在小窗里看。
        controller?.show('tray-settings')
        this.#openSettingsWindow()
        return
      case 'restart':
        // 自己写完草稿再重启，不经过 dsh：dsh 可能没开（F-05：草稿不丢）。
        runTask(this.#logger, 'tray-restart', () => this.shutdown('tray-restart', 0, this.#timings.flushMs, 'restart', true))
        return
      case 'quit':
        runTask(this.#logger, 'tray-quit', () => this.shutdown('tray-quit', 0, this.#timings.flushMs, 'user-quit'))
        return
    }
  }

  /**
   * 菜单在显示、隐藏、状态变化时整份重建。合并到下一轮事件循环再做：一次呼出会连着触发好几次，
   * 也不让重建菜单挡在显示窗口的路上（N-01）。
   */
  #scheduleTrayUpdate(): void {
    if (this.#tray === null || this.#trayTimer !== null || this.#finalized) return
    this.#trayTimer = setTimeout(() => {
      this.#trayTimer = null
      this.#updateTray()
    }, 0)
  }

  #updateTray(): void {
    const tray = this.#tray
    if (tray === null || this.#finalized) return
    try {
      tray.update(buildTrayModel({
        locale: this.#locale(),
        platform: this.#platform.platform,
        visible: this.#window?.isVisible() ?? false,
        shortcut: this.#shortcuts.status(),
        runtimeVersion: this.#platform.electronVersion,
        rendererHealthy: this.#health.healthy,
      }))
    } catch (error) {
      this.#logger.warn('tray.update-failed', { error: errorCode(error) })
    }
  }

  // ───────────────────────────── 冒烟测试与端到端测试 ─────────────────────────────

  #maybeStartSmoke(): void {
    if (this.#args.mode !== 'smoke' || this.#readyInfo === null || !this.#booted) return
    this.#startSmoke(this.#readyInfo)
  }

  /** info 为 null：界面一直没报告就绪，照实报告。 */
  #startSmoke(info: ReadyInfo | null): void {
    if (this.#smokeStarted || this.#finalized) return
    this.#smokeStarted = true
    if (this.#smokeTimer !== null) clearTimeout(this.#smokeTimer)
    this.#smokeTimer = null
    runTask(this.#logger, 'smoke', () => this.#runSmoke(info))
  }

  async #runSmoke(info: ReadyInfo | null): Promise<void> {
    const window = this.#window
    let windowShown = false
    let closeHides = false
    if (window !== null && this.#controller !== null && info !== null) {
      const shown = this.#events.wait('show', this.#timings.smokeWaitMs)
      this.#controller.show('smoke')
      windowShown = (await shown) || window.isVisible()
      await withTimeout(this.#shortcuts.settled(), this.#timings.smokeWaitMs, undefined)
      if (windowShown) closeHides = await this.#smokeCloseCheck(window)
    }
    const report: CompanionSmokeReport = {
      windowCreated: window !== null,
      windowShown,
      rendererReady: this.#rendererReady,
      editorMounted: info?.editorMounted ?? false,
      draftLoaded: info?.draftLoaded ?? false,
      shortcut: this.#shortcuts.status(),
      tray: this.#tray !== null,
      noSandbox: this.#platform.argv.includes('--no-sandbox'),
      closeHides,
    }
    if (this.#finalized) return
    this.#server.broadcast('smoke.report', report)
    this.#logger.info('smoke.reported', { windowShown, rendererReady: report.rendererReady, draftLoaded: report.draftLoaded, closeHides })
  }

  /** 向窗口发 close（等同 Alt+F4 等系统关闭）：应当只隐藏，窗口不销毁，进程不退出（审查 TC-11）。 */
  async #smokeCloseCheck(window: MainWindow): Promise<boolean> {
    const hidden = this.#events.wait('hide', this.#timings.smokeWaitMs)
    window.close()
    const result = (await hidden) || !window.isVisible()
    return result && !window.isDestroyed() && !this.#finalized
  }

  #e2eDeps(): E2eDeps {
    return {
      isVisible: () => this.#window?.isVisible() ?? false,
      show: (reason) => {
        this.#controller?.show(reason)
      },
      hide: (reason) => {
        this.#controller?.hide(reason)
      },
      waitForFocus: ms => (this.#window?.isFocused() === true ? Promise.resolve(true) : this.#events.wait('focus', ms)),
      waitForHidden: ms => (this.#window?.isVisible() === true ? this.#events.wait('hide', ms) : Promise.resolve(true)),
      askRenderer: (request, ms) => this.#askRenderer(request, ms),
      clipboard: this.#platform.clipboard,
      now: () => this.#platform.now(),
      copyTiming: () => ({ ...this.#copyTiming }),
      state: () => ({
        mode: this.#args.mode,
        booted: this.#booted,
        visible: this.#window?.isVisible() ?? false,
        focused: this.#window?.isFocused() ?? false,
        settingsVisible: this.#settingsWindow?.visible ?? false,
        rendererReady: this.#rendererReady,
        rendererHealthy: this.#health.healthy,
        tray: this.#tray !== null,
        shortcut: this.#shortcuts.status(),
        bounds: this.#window?.getBounds() ?? null,
      }),
    }
  }

  /**
   * 端到端：打开设置窗口，等设置页来取快照，经设置窗口的更新路径切换一次「¥ 转换」并等小窗的配置带回新值，再改回原值。
   * 验证的是 settings.get / settings.update 和配置重新应用这一圈（V0.1.6 design-spec 8）。
   */
  async #e2eSettings(): Promise<{ ok: boolean; data: Record<string, unknown>; error?: ErrorInfo }> {
    const settings = this.#settingsWindow
    if (settings === null) return { ok: false, data: { windowCreated: false } }
    this.#controller?.show('e2e-settings')
    const opened = settings.open('editor')
    if (!opened.ok) return { ok: false, data: {}, error: opened.error }
    const waitFor = async (check: () => boolean, ms: number): Promise<boolean> => {
      const deadline = this.#platform.now() + ms
      while (!check() && this.#platform.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20))
      return check()
    }
    const stateRequested = await waitFor(() => settings.stateRequested, 5000)
    await settings.refresh()
    const before = settings.current?.config.convertYen
    if (before === undefined) return { ok: false, data: { stateRequested, loaded: false } }
    const toggle = async (value: boolean): Promise<boolean> => {
      const result = await settings.update({ convertYen: value })
      if (!result.ok || !result.value.ok) return false
      return waitFor(() => {
        runTask(this.#logger, 'e2e-settings-refresh', settings.refresh())
        return settings.current?.config.convertYen === value && this.#config?.convertYen === value
      }, 5000)
    }
    const toggled = await toggle(!before)
    const reverted = await toggle(before)
    settings.close()
    return {
      ok: stateRequested && toggled && reverted,
      data: { windowCreated: settings.windowCreated, stateRequested, toggled, reverted },
    }
  }

  #askRenderer(request: RendererE2eRequest, timeoutMs: number): Promise<E2eRendererResult | null> {
    const window = this.#window
    if (window === null || !this.#rendererReady) return Promise.resolve(null)
    const id = this.#e2eReplies.nextId()
    const reply = this.#e2eReplies.wait(id, timeoutMs)
    window.send('e2e', { id, ...request })
    return reply
  }

  // ───────────────────────────── 退出 ─────────────────────────────

  /** 已经开始退出。写成方法：await 之后状态可能变了，直接读属性会被类型收窄。 */
  #exiting(): boolean {
    return this.#quitting
  }

  #autostartOptions(): { root: string; home?: string } {
    return { root: this.#args.root, ...(this.#home === undefined ? {} : { home: this.#home }) }
  }

  /**
   * 所有退出路径共用一次写回：shutdown 请求、before-quit、信号可能先后到达。
   * 库的写入也在本进程里，所以还要等已经发出的请求做完：刚点的保存不在写到一半时断掉。
   */
  #beginExit(reason: string, flushMs: number | null): Promise<void> {
    if (this.#exitFlush !== null) return this.#exitFlush
    this.#quitting = true
    this.#logger.info('exit.begin', { reason })
    this.#exitFlush = flushMs === null
      ? withTimeout(this.#backend.idle(), this.#timings.signalFlushMs, undefined)
      : withTimeout(Promise.allSettled([
        this.#flush.flush(flushMs).then((result) => { this.#logger.info('exit.flush', { result }) }),
        this.#entryEditor?.flushForExit() ?? Promise.resolve(),
      ]).then(() => this.#backend.idle()), flushMs, undefined)
    return this.#exitFlush
  }

  async #exitNow(code: number, bye: ByeReason | null, relaunch = false): Promise<void> {
    if (this.#finalized) return
    this.#finalized = true
    this.#quitting = true
    // 上面的等待可能超时了，草稿还有没写完的：先同步写掉，再做别的（发信号的一方随时可能 SIGKILL）。
    this.#entryEditor?.flushForSyncExit()
    this.#backend.flushDraftsSync()
    this.#cleanup()
    try {
      await this.#server.stop(bye)
    } catch (error) {
      this.#logger.warn('exit.step-failed', { step: 'host-server', error: errorCode(error) })
    }
    // 等对方收完 bye 的这一小段时间里界面仍可能存了一次。放锁之后就不能再写了。
    this.#backend.flushDraftsSync()
    try {
      await this.#locks?.release()
    } catch (error) {
      this.#logger.warn('exit.step-failed', { step: 'lock', error: errorCode(error) })
    }
    if (relaunch) this.#platform.relaunch(relaunchArgs(this.#platform.argv))
    this.#logger.info('exit', { code, relaunch, ms: this.#platform.now() - this.#startedAt })
    this.#platform.exit(code)
  }

  #cleanup(savePrefs = true): void {
    const steps: [string, () => void][] = [
      ['timers', () => {
        if (this.#heldTimer !== null) clearInterval(this.#heldTimer)
        for (const timer of [this.#hideTimer, this.#trayTimer, this.#smokeTimer]) {
          if (timer !== null) clearTimeout(timer)
        }
        this.#heldTimer = null
        this.#hideTimer = null
        this.#trayTimer = null
        this.#smokeTimer = null
        this.#controller?.dispose()
        this.#entryEditor?.dispose()
        this.#settingsWindow?.dispose()
        this.#health.dispose()
        this.#flush.dispose()
        this.#e2eReplies.dispose()
        this.#events.dispose()
      }],
      ['prefs', () => {
        if (savePrefs) this.#prefs.flushSync()
      }],
      ['shortcuts', () => {
        this.#shortcuts.dispose()
        this.#platform.shortcuts.unregisterAll()
      }],
      ['tray', () => {
        this.#tray?.destroy()
      }],
    ]
    for (const [step, run] of steps) {
      try {
        run()
      } catch (error) {
        this.#logger.warn('exit.step-failed', { step, error: errorCode(error) })
      }
    }
  }
}
