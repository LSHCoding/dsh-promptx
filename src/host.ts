// PromptX 的 Host 组装：优化、生成标题标签、外观同步、Electron 运行时、和常驻小程序的连接、dsh 配置页的路由。
// 只做组装和转发，业务逻辑都在各功能域目录里。库、草稿、设置由小程序自己读写（V0.1.10 design-spec 1、5.5）。
//
// 生命周期（design-spec 4.1）：apply 顶层同步注册所有监听和 effect；主 effect 的 setup 只创建对象，
// 下载运行时、连接和启动小程序都在后台任务里。清理时只断开连接，不结束小程序：dsh 退出、插件停用之后它继续运行。

import type { Context } from '@deepseek-ai/cordis'
import { createAssistantMessage } from '@deepseek-ai/dsh-llm'
// 只为类型合并：ctx.storageDomain（存储）和 settings/document-updated 事件（设置）。
import type {} from '@deepseek-ai/dsh-settings'
import type {} from '@deepseek-ai/dsh-storage-domain'
import { background } from './background.ts'
import { CompanionConnector } from './companion/connector.ts'
import { installApp, removeOldCopies } from './companion/install.ts'
import { buildLaunchSpec, resolveAppDir } from './companion/launch.ts'
import { importLegacyData } from './companion/legacy-import.ts'
import { RuntimeManager } from './companion/runtime.ts'
import { type ConfigRefs, readConfig, RUNTIME_SOURCES } from './config.ts'
import { attachAgentHandlers } from './host-handlers.ts'
import { suggestPromptMetadata } from './library/suggest-metadata.ts'
import { readAppBuild } from './local/app-build.ts'
import { readLauncherScript, writeLauncherEntry } from './local/launcher-entry.ts'
import { errorDetail } from './local/process-utils.ts'
import { OptimizeService } from './optimize/service.ts'
import { profileHash, promptxPaths, resolveDshHome } from './paths.ts'
import type { HostPeer, LlmLike, ModelSelection } from './services.ts'
import { DEFAULT_SHORTCUT, resolveLibraryDir } from './settings/location.ts'
import { readSettings } from './settings/store.ts'
import { PromptxError, toErrorInfo } from './shared/errors.ts'
import { DEFAULT_INSTRUCTION } from './shared/instructions.ts'
import type { CompanionMode } from './shared/protocol.ts'
import { RpcError } from './shared/rpc.ts'
import type { AppConfig, CompanionSettings, CompanionState, ConfigUpdateResult, ErrorInfo, HostState, PanelStatus, PromptxConfig } from './shared/types.ts'
import { type Appearance, type AppearanceLocale, mapLocaleTag, resolveAppearance, resolveInstructionLocale } from './web/appearance.ts'
import { loginEntryUrl, planOpenSettings, type WebEntryUrlLike } from './web/open-settings.ts'
import { isE2eEnabled, registerRoutes, type FetchRegistry } from './web/routes.ts'
import { StatusStore } from './web/status-store.ts'

/** 用到的 dsh 服务里没有官方类型包可引的几个（或依赖太重的），按用到的方法写最小接口。 */
interface WebAppLike {
  getAdvertisedUrl(): string
}
type ConnectionLike = FetchRegistry
interface SettingsLike {
  configure(presentation: { auto?: boolean }, owner?: unknown): () => void
  describe(): ReadonlyArray<{ ns: string; value: unknown }>
  update(ns: string, patch: object, expectedRevision?: number): Promise<void>
}
interface ConfigEditorLike {
  entries?: () => Iterable<{ options?: { name?: string }; fiber?: { effectiveConfig?: unknown } | undefined }>
}

/** cordis 的 ctx.get 对没有类型声明的服务返回 any；统一经这里转成 unknown，由调用处按用到的方法收窄，避免 any 扩散。 */
function optional(ctx: Context, name: string): unknown {
  return (ctx.get as (name: string) => unknown)(name)
}

/** 插件条目在 cordis.patch.yml 里的 id，也是 dsh 设置的命名空间。 */
const SETTINGS_NAMESPACE = 'promptx'

/**
 * Host 自己推断的系统语言：小程序还没上报过语言时才用（之后以小程序报的为准，它能读到系统的语言列表）。
 * Node 的默认语言来自 LANG 等环境变量，从访达启动的桌面版里可能没有，所以只是兜底。
 */
function hostSystemLocale(): AppearanceLocale {
  try {
    return mapLocaleTag(Intl.DateTimeFormat().resolvedOptions().locale) ?? 'en'
  } catch {
    return 'en'
  }
}

export function startPromptxHost(ctx: Context, config: ConfigRefs): void {
  const logger = ctx.logger('promptx')
  const dshHome = resolveDshHome(optional(ctx, 'dshHomePath') as ((...segments: string[]) => string) | undefined)
  const paths = promptxPaths(dshHome)
  const profileName = (optional(ctx, 'profileContext') as { name: string } | undefined)?.name ?? ''
  const profile = { name: profileName === '' ? 'default' : profileName, hash: profileHash(profileName === '' ? undefined : profileName) }
  // 桌面版的 Host 进程以 ELECTRON_RUN_AS_NODE=1 运行（dsh 官方 apps/desktop 的约定）。
  const desktop = process.env.ELECTRON_RUN_AS_NODE === '1'
  const e2e = isE2eEnabled(process.env)
  const mode: CompanionMode = e2e ? 'e2e' : 'normal'

  let settings: SettingsLike | undefined
  let reportedLocale: string | null = null
  let appearance: Appearance = { locale: null, theme: 'system' }
  /** 小程序上报的界面语言（dsh 没有语言偏好时它跟随系统语言）。 */
  let companionLocale: AppearanceLocale | null = null
  let companionPid: number | undefined
  /** 小程序上报的界面崩溃状态：运行中但界面正在重新加载时显示在配置页。 */
  let rendererError: ErrorInfo | null = null

  // ─────────── 设置、外观、技能目录 ───────────

  const legacyConfig = (): AppConfig => {
    const { runtimeSource: _, ...rest } = readConfig(config)
    return rest
  }
  const withLibraryDir = (appConfig: AppConfig): CompanionSettings => ({
    config: appConfig,
    effectiveLibraryDir: resolveLibraryDir(appConfig.libraryDir, { dshHome, defaultLibrary: paths.defaultLibrary }),
  })
  /** 小程序最近一次给的设置。还没连上时先用它的设置文件；文件也没有（还没启动过）时用旧 Config，首次导入的就是这份。 */
  let appSettings = ((): CompanionSettings => {
    const stored = readSettings(paths.root)
    return withLibraryDir(stored.state === 'ok' ? stored.settings.config : legacyConfig())
  })()
  /** 配置页显示的配置。runtimeSource 在小程序启动之前就要用，仍存在 dsh 的 Config 里。 */
  const panelSettings = (): { config: PromptxConfig; effectiveLibraryDir: string } => ({
    config: { ...appSettings.config, runtimeSource: config.runtimeSource.get() },
    effectiveLibraryDir: appSettings.effectiveLibraryDir,
  })
  const useSettings = (next: CompanionSettings): void => {
    appSettings = next
    store.patch(panelSettings())
  }
  // 优化默认指令的语言和小窗界面一致（需求 O-08，design-spec 4.7，审查 F5）。
  const instructionLocale = () => resolveInstructionLocale(appearance, companionLocale ?? hostSystemLocale())

  const skillSettings = (): { dirs: string[]; agentsHome: string | undefined } => {
    const result = { dirs: [] as string[], agentsHome: undefined as string | undefined }
    try {
      const editor = (optional(ctx, 'configEditor') as ConfigEditorLike | undefined)
      for (const entry of editor?.entries?.() ?? []) {
        if (entry.options?.name !== '@deepseek-ai/dsh-skill-filesystem') continue
        const effective = entry.fiber?.effectiveConfig
        if (typeof effective !== 'object' || effective === null) continue
        const dirs = (effective as { customSkillDirs?: unknown }).customSkillDirs
        if (Array.isArray(dirs)) result.dirs.push(...dirs.filter((d): d is string => typeof d === 'string'))
        const agentsHome = (effective as { agentsHome?: unknown }).agentsHome
        if (typeof agentsHome === 'string' && agentsHome !== '') result.agentsHome = agentsHome
      }
    } catch {
      // configEditor 的结构不是公开契约，读不到时不检查用户另配的技能目录（design-spec 7.4、已知限制 6）。
    }
    return result
  }
  /** 小程序看不到 dsh 的设置和环境变量，由这里告诉它（V0.1.10 design-spec 3）。 */
  const hostState = (): HostState => {
    const skills = skillSettings()
    return {
      locale: appearance.locale,
      theme: appearance.theme,
      skillDirs: skills.dirs,
      agentsHome: skills.agentsHome ?? process.env.DSH_AGENTS_HOME ?? null,
    }
  }

  // ─────────── 服务 ───────────

  /** 清理旧的运行时和安装副本时不能动启动入口指着的那份：dsh 没开时用户和开机自启靠它启动。 */
  const launcherScript = () => readLauncherScript(paths.root)
  const runtime = new RuntimeManager({ root: paths.runtime, getSource: () => config.runtimeSource.get(), profile, launcherScript, logger })
  const store = new StatusStore({
    ...panelSettings(),
    defaultShortcut: DEFAULT_SHORTCUT,
    defaultInstruction: { zh: DEFAULT_INSTRUCTION.zh, en: DEFAULT_INSTRUCTION.en },
    runtime: runtime.status(),
    companion: { state: 'stopped' },
    shortcut: null,
    platform: process.platform,
  })
  const getLlm = () => optional(ctx, 'llm') as LlmLike | undefined
  const getModel = () => (optional(ctx, 'agentDefaultModel') as { currentSelection(): ModelSelection } | undefined)?.currentSelection()
  const metadataAbort = new AbortController()
  // connector 在下面才创建；这些闭包只在它创建之后才会被调用。
  const peer = (): HostPeer | null => connector.peer()
  const optimize = new OptimizeService({
    getLlm,
    getModel,
    getInstruction: () => appSettings.config.optimizeInstruction,
    getLocale: instructionLocale,
    emit: (event) => {
      peer()?.notify('optimize.event', event)
    },
    createAssistantMessage: (text, source) => createAssistantMessage({ content: [{ type: 'text', text }], source }),
    logger,
  })

  /** dsh 的 settings 服务还没到时不推：那时读到的是默认外观，会盖掉小程序记着的上一次的，小窗跟着闪一下。 */
  const pushHostState = () => {
    if (settings !== undefined) peer()?.notify('host.state', hostState())
  }
  /** 配置页上的小程序状态。运行中时显示界面崩溃后正在重新加载的情况（design-spec 5.4，审查 CR-03）。 */
  const companionView = (state: CompanionState, error: ErrorInfo | undefined, exhausted: boolean): PanelStatus['companion'] => {
    const shown = state === 'running' ? (rendererError ?? undefined) : error
    return { state, ...(shown === undefined ? {} : { error: shown }), restartsExhausted: exhausted }
  }
  const refreshAppearance = () => {
    appearance = resolveAppearance({ describe: () => settings?.describe() ?? [], reportedLocale })
    pushHostState()
  }

  const openSettings = () => planOpenSettings(store, {
    desktop,
    webUrl: () => {
      const webApp = (optional(ctx, 'webApp') as WebAppLike | undefined)
      const webServer = optional(ctx, 'webServer')
      if (webApp === undefined || webServer === undefined) return null
      // dsh 0.2.2-rc.2 起 Connection 去掉了带口令地址的方法，带口令的地址由 dsh-host-authentication-token 在
      // webServer 的 'webserver/entry-url' 事件里推入条目（dsh-host-webserver 声明，0.3.0-rc.1 和 0.4.0-rc.1 相同）。
      // 这个事件没有随 PromptX 依赖的类型包导出，ctx.emit 的类型表里没有，所以和 'loader/volatile-update' 一样强转调用。
      // 第一个参数 webServer 是 cordis emit 的 thisArg，等同官方 web-app 的 ctx.emit(ctx.webServer, 'webserver/entry-url', ...)。
      // ctx.emit 是绑定到事件服务的函数，不能用 emit.call(webServer, ...) 传 thisArg：那样 webServer 会被丢掉。
      // 带口令的地址只交给小程序用系统打开，不写日志、不落盘（design-spec 4.8）。
      return loginEntryUrl((baseUrl, entries) => {
        ;(ctx.emit as unknown as (thisArg: object, name: string, baseUrl: string, entries: WebEntryUrlLike[]) => void)
          .call(ctx, webServer as object, 'webserver/entry-url', baseUrl, entries)
      }, webApp.getAdvertisedUrl())
    },
  })

  /** 显示小窗、打开设置窗口、e2e 这些要小程序连着才能做的事。 */
  const connectedPeer = (): HostPeer => {
    const channel = peer()
    if (channel === null) throw new PromptxError('promptx/channel/closed')
    return channel
  }

  /**
   * dsh 配置页的「保存」。runtimeSource 写进 dsh 的 Config，其余字段交给小程序校验和写入。
   * 和原来一样，有一个字段不合法就一个也不写：先检查 runtimeSource，再等小程序的结果，最后才写 dsh。
   */
  const updateConfig = async (patch: Record<string, unknown>): Promise<ConfigUpdateResult> => {
    const { runtimeSource, ...rest } = patch
    const source = RUNTIME_SOURCES.find(item => item === runtimeSource)
    if (runtimeSource !== undefined && source === undefined) return { ok: false, errors: { runtimeSource: 'value-invalid' } }
    if (Object.keys(rest).length > 0) {
      try {
        const result = await connectedPeer().request('settings.update', { patch: rest })
        if (!result.ok) return result
      } catch (error) {
        return { ok: false, errors: {}, error: error instanceof RpcError ? error.info : toErrorInfo(error) }
      }
    }
    if (source !== undefined) {
      try {
        if (settings === undefined) throw new PromptxError('promptx/settings/unavailable')
        await settings.update(SETTINGS_NAMESPACE, { runtimeSource: source })
      } catch (error) {
        return { ok: false, errors: {}, error: { ...toErrorInfo(error), code: 'promptx/settings/unavailable' } }
      }
    }
    return { ok: true }
  }

  /** 本插件带的小程序装在哪；还没装过时为 null。 */
  let installedDir: string | null = null

  const connector: CompanionConnector = new CompanionConnector({
    root: paths.root,
    profile: profile.name,
    readBuild: () => readAppBuild(resolveAppDir()),
    prepareLaunch: async (signal) => {
      const { executable } = await runtime.ensure(signal)
      const app = await installApp(resolveAppDir(), paths.app)
      installedDir = app.dir
      if (process.platform === 'darwin' && app.newest) {
        // 写不了启动入口不影响这次启动，只是 dsh 没开时没有地方打开小程序。
        try {
          const written = await writeLauncherEntry({ root: paths.root, executable, appDir: app.dir, version: app.build.version })
          if (written === 'foreign') logger.warn('another app already uses the name of the PromptX launcher; leaving it alone')
        } catch (error) {
          logger.warn('cannot write the PromptX launcher: %s', errorDetail(error))
        }
      }
      return buildLaunchSpec({ executable, appDir: app.dir, root: paths.root, mode, env: process.env, platform: process.platform })
    },
    beforeSpawn: signal => importLegacyData({
      root: paths.root,
      facility: ctx.storageDomain,
      profileHash: profile.hash,
      settings: () => ({ config: legacyConfig(), dsh: hostState() }),
      signal,
      logger,
    }),
    attach: (channel) => {
      attachAgentHandlers(channel, {
        optimize,
        // 隔离端到端测试走手填路径，避免调用维护者配置的模型。
        suggestMetadata: text => e2e ? Promise.resolve(null) : suggestPromptMetadata(text, {
          getLlm,
          getModel,
          hasTitle: async title => (await channel.request('library.hasTitle', { title })).exists,
          signal: metadataAbort.signal,
        }),
        openSettings,
        onStatus: (status) => {
          companionLocale = status.locale
          rendererError = status.rendererError
          const companion = companionView(connector.state(), connector.error(), connector.restartsExhausted())
          store.patch({ shortcut: status.shortcut, companion })
        },
        onSettings: useSettings,
      })
    },
    onReady: (_channel, app) => {
      companionPid = app.pid
      store.patch({ companionPid })
      useSettings(app.settings)
      pushHostState()
      const keep = installedDir === null ? [app.appDir] : [app.appDir, installedDir]
      background(logger, 'remove old companion copies', removeOldCopies(paths.app, { keep, launcherScript }, logger))
    },
    onStateChange: (state, error) => {
      // 新进程会重新上报；旧进程的界面状态不再有意义。
      if (state !== 'running') rendererError = null
      store.patch({ companion: companionView(state, error, connector.restartsExhausted()) })
    },
    onProcess: (event) => {
      if (event.type === 'connected') return runtime.acquireLease(event.electron, event.pid)
      // 旧进程退出的消息可能晚于新进程连上。
      if (companionPid === event.pid) companionPid = undefined
      store.patch({ companionPid })
      return runtime.releaseLease(event.pid)
    },
    logger,
  })

  // ─────────── 配置变化（必须在 apply 顶层的 ctx 上监听，Loader 只投递给插件自己的 fiber） ───────────

  // 除了 runtimeSource，其余字段只有首次导入时才读。
  const onVolatileUpdate = () => {
    store.patch(panelSettings())
  }
  ;(ctx.on as unknown as (name: string, listener: (paths: string[][]) => void) => () => boolean).call(ctx, 'loader/volatile-update', onVolatileUpdate)

  // ─────────── dsh 设置：自带配置页、读语言和明暗、写配置 ───────────

  ctx.inject(['settings'], (child) => {
    const service = (optional(child, 'settings') as SettingsLike | undefined)
    if (service === undefined) return
    settings = service
    child.effect(() => service.configure({ auto: false }, ctx.fiber), 'promptx: own config page')
    // 不只看语言和明暗的命名空间：技能目录也可能变了，要一起告诉小程序。
    child.on('settings/document-updated', refreshAppearance)
    child.effect(() => () => {
      settings = undefined
    }, 'promptx: settings handle')
    refreshAppearance()
  })

  // ─────────── 给配置页的 /api 路由 ───────────

  ctx.inject(['connection'], (child) => {
    const service = (optional(child, 'connection') as ConnectionLike | undefined)
    if (service === undefined) return
    const disposers = registerRoutes(service, {
      store,
      updateConfig,
      companion: {
        restart: () => connector.restart(),
        show: () => {
          connectedPeer().notify('window.command', { command: 'show' })
        },
        // 插件页只留小窗和运行时（V0.1.6 追加 3），其他设置由这里打开小程序的设置窗口。
        settings: () => {
          connectedPeer().notify('window.command', { command: 'settings' })
        },
      },
      runtime: {
        download: async () => {
          runtime.resume()
          if (connector.state() !== 'running') await connector.restart()
        },
        remove: async () => {
          // 停不下来时抛错，不往下删：它还在用运行时。
          await connector.stop('runtime-delete')
          const result = await runtime.remove()
          store.patch({ runtime: runtime.status() })
          return result
        },
      },
      reportClientState: (state) => {
        if (state.locale !== reportedLocale) {
          reportedLocale = state.locale
          refreshAppearance()
        }
      },
      e2e: e2e ? command => connectedPeer().request('e2e.run', command, { timeoutMs: 60_000 }) : undefined,
      logger,
    })
    child.effect(() => async () => {
      await Promise.allSettled(disposers.map(dispose => dispose()))
    }, 'promptx: routes')
  })

  // ─────────── 主 effect：运行时、小程序 ───────────

  ctx.effect(() => {
    const offRuntime = runtime.onChange((status) => {
      store.patch({ runtime: status })
    })
    connector.start()
    return async () => {
      metadataAbort.abort()
      offRuntime()
      // 只断开连接。小程序还在用运行时，它的租约也留着。
      await connector.close('host-closing').catch(() => {})
      optimize.dispose()
      runtime.dispose()
      store.close()
    }
  }, 'promptx: companion lifecycle')
}
