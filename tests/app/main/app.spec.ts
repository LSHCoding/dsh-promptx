// CompanionApp 的集成测试：假平台 + 真实的数据层（临时数据目录）+ 真实的 socket 服务端（FakeHost 用 Host 的连接代码连上来）+ 假界面。
// 覆盖启动顺序、单实例、配置与外观、dsh 连上和断开、窗口与快捷键、IPC、退出前写完草稿、渲染进程崩溃、冒烟和端到端模式。

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { CompanionApp, relaunchArgs, type CompanionTimings } from '../../../src/app/main/app.ts'
import { companionPaths, type CompanionPaths } from '../../../src/app/main/args.ts'
import { IPC_CHANNELS } from '../../../src/app/main/channels.ts'
import { SettingsWindowManager } from '../../../src/app/main/settings-window.ts'
import { physicalShortcutKey, shortcutLockPath } from '../../../src/app/main/shortcut-lock.ts'
import type { EntryEditorSnapshot, ResolvedConfig, SettingsSnapshot } from '../../../src/shared/bridge.ts'
import { readDiscovery, runFiles } from '../../../src/local/discovery.ts'
import { settingsPath } from '../../../src/settings/store.ts'
import { PromptxError } from '../../../src/shared/errors.ts'
import { initialWindowBounds } from '../../../src/shared/layout.ts'
import { RPC_ERROR, type CompanionLaunch, type CompanionMode, type E2eResult } from '../../../src/shared/protocol.ts'
import type { AppConfig, CompanionSettings, CompanionStatus, DraftRecord, HostState, SettingsData } from '../../../src/shared/types.ts'
import { shortTempParent } from '../../companion/helpers.ts'
import { DEFAULT_APP_CONFIG } from '../../fixtures/app-config.ts'
import {
  BASE_CONFIG,
  FakeHost,
  FakePlatform,
  FakeRenderer,
  FakeWindow,
  sleep,
  until,
  WORK_AREA,
  type FakePlatformOptions,
} from './fakes.ts'
import { MemoryLogger, trapProcessErrors, useTempDir } from './helpers.ts'

trapProcessErrors()
const tempDir = useTempDir('app', shortTempParent())

const FAST: Partial<CompanionTimings> = {
  flushMs: 300,
  signalFlushMs: 100,
  heldRetryMs: 30,
  settingsToastMs: 60,
  smokeWaitMs: 500,
  smokeReportMs: 300,
  rendererUnresponsiveMs: 80,
}

const SENTINEL = 'PROMPTX_SENTINEL_写作助手'

interface Harness {
  app: CompanionApp
  platform: FakePlatform
  /** 连上来的 dsh；start() 之后还没有，用 connect() 连。 */
  host: FakeHost
  logger: MemoryLogger
  root: string
  paths: CompanionPaths
  /** 取锁、放锁的次数。 */
  locks: { taken: number; released: number; lose: () => void }
}

interface StartOptions {
  platform?: FakePlatformOptions
  mode?: CompanionMode
  launch?: CompanionLaunch
  timings?: Partial<CompanionTimings>
  /** 启动前写好的 settings.json 里和默认值不同的部分。 */
  config?: Partial<AppConfig>
  dsh?: Partial<HostState>
  /** 启动前写好的 prefs.json 内容。 */
  prefs?: unknown
  /** 单实例锁已经被别人拿着。 */
  locked?: boolean
}

const running: Harness[] = []
const hosts: FakeHost[] = []

// 记下测试期间创建的计时器：小程序退出后不能留下任何还在跑的 interval 或没到期的 timeout。
const pendingTimers = new Set<unknown>()
const realTimers = {
  setTimeout: globalThis.setTimeout,
  clearTimeout: globalThis.clearTimeout,
  setInterval: globalThis.setInterval,
  clearInterval: globalThis.clearInterval,
}

beforeEach(() => {
  pendingTimers.clear()
  globalThis.setTimeout = ((callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    const handle = realTimers.setTimeout((...inner: unknown[]) => {
      pendingTimers.delete(handle)
      callback(...inner)
    }, ms, ...args)
    pendingTimers.add(handle)
    return handle
  }) as typeof setTimeout
  globalThis.clearTimeout = (handle?: Parameters<typeof clearTimeout>[0]) => {
    pendingTimers.delete(handle)
    realTimers.clearTimeout(handle)
  }
  globalThis.setInterval = ((callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    const handle = realTimers.setInterval(callback, ms, ...args)
    pendingTimers.add(handle)
    return handle
  }) as typeof setInterval
  globalThis.clearInterval = (handle?: Parameters<typeof clearInterval>[0]) => {
    pendingTimers.delete(handle)
    realTimers.clearInterval(handle)
  }
})

afterEach(async () => {
  try {
    for (const harness of running.splice(0)) {
      if (harness.platform.exitCode === null) await harness.app.shutdown('test-end', 0, null)
      for (const host of hosts.splice(0)) host.close()
    }
    // 退出时排下的 setTimeout(0)、管道写完的回调都在这一小段时间里结束。
    await sleep(20)
    expect(pendingTimers.size).toBe(0)
  } finally {
    Object.assign(globalThis, realTimers)
  }
})

type Started = Omit<Harness, 'host'>

function start(options: StartOptions = {}): Started {
  const platform = new FakePlatform(options.platform)
  const logger = new MemoryLogger()
  const root = join(tempDir(), 'dsh', 'promptx')
  const paths = companionPaths(root)
  mkdirSync(root, { recursive: true })
  if (options.prefs !== undefined) writeFileSync(paths.prefs, JSON.stringify(options.prefs))
  if (!existsSync(settingsPath(root))) {
    const config = { ...DEFAULT_APP_CONFIG, ...options.config }
    writeFileSync(settingsPath(root), JSON.stringify({ version: 1, config, dsh: options.dsh ?? {} }))
  }
  const locks = { taken: 0, released: 0, lose: () => {} }
  const app = new CompanionApp({
    platform,
    args: { root, mode: options.mode ?? 'normal', launch: options.launch ?? 'host' },
    paths,
    build: { version: '0.1.10', build: 'aaaaaaaaaaaa' },
    appDir: '/lib/app',
    logger,
    acquireLocks: (onLost) => {
      if (options.locked === true) return Promise.resolve(null)
      locks.taken++
      locks.lose = onLost
      return Promise.resolve({
        release: () => {
          locks.released++
          return Promise.resolve()
        },
      })
    },
    home: tempDir(),
    timings: { ...FAST, ...options.timings },
  })
  app.start()
  const harness = { app, platform, logger, root, paths, locks }
  running.push(harness as Harness)
  return harness
}

async function connect(harness: Started, profile?: string): Promise<FakeHost> {
  const host = await FakeHost.connect(harness.root, profile)
  hosts.push(host)
  return host
}

const ENTRY = '---\nid: a\ntitle: A\ntags: []\nfavorite: false\ncreated: 2026-11-08T00:00:00Z\nupdated: 2026-11-08T00:00:00Z\n---\n\n原条目'

/** 往默认库里放一条 a.md。 */
function writeEntry(root: string, name = 'a.md'): string {
  const file = join(root, 'library', name)
  mkdirSync(join(root, 'library'), { recursive: true })
  writeFileSync(file, ENTRY)
  return file
}

function storedDraft(root: string, scope: 'main' | 'entry' = 'main'): DraftRecord | null {
  const file = join(root, 'drafts', `${scope}.json`)
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) as DraftRecord : null
}

/** 启动、ready、等窗口建好，连上一个 dsh 并收到快捷键状态。 */
async function boot(options: StartOptions = {}): Promise<Harness & { renderer: FakeRenderer }> {
  const harness = start(options)
  harness.platform.ready()
  await until(() => harness.platform.windows.length >= 1, 2000, 'window')
  const renderer = new FakeRenderer(harness.platform)
  const host = await connect(harness)
  await until(() => host.of('status').length > 0, 2000, 'boot')
  return { ...harness, host, renderer }
}

function statuses(host: FakeHost): CompanionStatus[] {
  return host.of('status') as CompanionStatus[]
}

describe('startup order (design-spec 5.3, 5.4)', () => {
  it('opens the endpoint before app ready and before any window, and only records what dsh reports', async () => {
    const harness = start()
    const host = await connect(harness)
    host.state({ theme: 'dark' })
    await until(() => (JSON.parse(readFileSync(settingsPath(harness.root), 'utf8')) as { dsh: HostState }).dsh.theme === 'dark', 2000, 'stored dsh state')
    expect(harness.platform.windows).toHaveLength(0)
    expect(harness.platform.calls).toEqual([])
    // 外观早到了也只记下：nativeTheme、系统语言在 ready 之前不保证可用。
    expect(harness.platform.appearanceBeforeReady).toBe(false)
    expect(harness.app.config).toBeNull()
    expect(host.connection.app).toMatchObject({
      pid: 4242, appVersion: '0.1.10', build: 'aaaaaaaaaaaa', electron: '44.10.2', appDir: '/lib/app',
      settings: { config: DEFAULT_APP_CONFIG, effectiveLibraryDir: join(harness.root, 'library') },
    })
  })

  it('works without any dsh: window, shortcut, tray, drafts and library', async () => {
    const { platform, root } = start()
    platform.ready()
    await until(() => platform.windows.length === 1 && platform.shortcuts.registered.size === 1, 2000, 'boot')
    const renderer = new FakeRenderer(platform)
    await expect(renderer.call('draft.load', {})).resolves.toEqual({ ok: true, value: { record: null } })
    await expect(renderer.call('draft.save', { text: '没有 dsh', selection: null, binding: null })).resolves.toMatchObject({ ok: true })
    expect(storedDraft(root)?.text).toBe('没有 dsh')
    await expect(renderer.call('library.save', { text: '# 标题\n\n正文', binding: null, folder: null, mode: 'normal', requestId: 'r1' }))
      .resolves.toMatchObject({ ok: true, value: { kind: 'saved', created: true } })
    expect(await renderer.invoke(IPC_CHANNELS.getConfig)).toMatchObject({ dsh: null })
  })

  it('leaves without touching any file when another companion already runs', async () => {
    const harness = start({ locked: true, prefs: { version: 1, editorWidth: 600, window: { x: 0, y: 0, width: 900, height: 500 } } })
    harness.platform.ready()
    await expect(harness.platform.exited).resolves.toBe(0)
    await sleep(20)
    expect(harness.platform.windows).toHaveLength(0)
    expect(readdirSync(harness.root).sort()).toEqual(['prefs.json', 'settings.json'])
    expect(harness.platform.shortcuts.calls).toEqual([])
  })

  it('exits with code 1 when the locks cannot be taken at all', async () => {
    const root = join(tempDir(), 'dsh', 'promptx')
    const platform = new FakePlatform()
    const logger = new MemoryLogger()
    const app = new CompanionApp({
      platform, args: { root, mode: 'normal', launch: 'host' }, paths: companionPaths(root),
      build: { version: '0.1.10', build: 'aaaaaaaaaaaa' }, appDir: '/lib/app', logger,
      acquireLocks: () => Promise.reject(Object.assign(new Error('EACCES: /private/path'), { code: 'EACCES' })),
    })
    app.start()
    await expect(platform.exited).resolves.toBe(1)
    expect(logger.find('start.failed')?.fields).toEqual({ error: 'Error:EACCES' })
  })

  it('on ready becomes an accessory app with only an Edit menu, creates the hidden window, the tray and the shortcut', async () => {
    const { platform, host } = await boot()
    expect(platform.calls.slice(0, 4)).toEqual(['becomeAccessory', 'installEditMenu', 'createWindow', 'createTray'])
    expect(platform.window.visible).toBe(false)
    expect(platform.window.options).toEqual({ width: 980, height: 600, backgroundColor: '#ffffff' })
    expect([...platform.shortcuts.registered.keys()]).toEqual(['Control+P'])
    await until(() => statuses(host).some(status => status.shortcut?.registered === true), 2000, 'status')
    expect(host.lastStatus()).toEqual({ shortcut: { accelerator: 'Control+P', registered: true }, tray: true, visible: false, locale: 'en', rendererError: null })
    expect(platform.appearanceBeforeReady).toBe(false)
  })

  it('keeps running without a tray (only logged) and still registers the shortcut', async () => {
    const harness = start()
    harness.platform.trayFails = true
    harness.platform.ready()
    const host = await connect(harness)
    await until(() => statuses(host).some(status => status.shortcut?.registered === true), 2000, 'status')
    expect(host.lastStatus()).toMatchObject({ tray: false })
    expect(harness.logger.events('warn')).toContain('tray.failed')
    expect(harness.platform.exitCode).toBeNull()
  })

  it('exits with code 1 when the window cannot be created', async () => {
    const harness = start()
    harness.platform.windowFails = true
    harness.platform.ready()
    await expect(harness.platform.exited).resolves.toBe(1)
    expect(harness.logger.events('error')).toContain('boot.window-failed')
  })

  it('shows the window once it exists when the user opened the launcher, and stays hidden otherwise', async () => {
    const opened = start({ launch: 'launcher' })
    await sleep(20)
    expect(opened.platform.windows).toHaveLength(0)
    opened.platform.ready()
    await until(() => opened.platform.windows[0]?.visible === true, 2000, 'shown')
    for (const launch of ['host', 'autostart'] as const) {
      const hidden = start({ launch })
      hidden.platform.ready()
      await until(() => hidden.platform.tray !== null, 2000, 'boot')
      await sleep(20)
      expect(hidden.platform.window.visible).toBe(false)
    }
  })

  it('shows the running window when the launcher is opened again, but not for a dsh or login launch', async () => {
    const { platform } = await boot()
    platform.secondInstance(['Electron', '/lib/app', '--promptx-companion=/x', '--promptx-launch=host'])
    platform.secondInstance(['Electron', '/lib/app', '--promptx-companion=/x', '--promptx-launch=autostart'])
    expect(platform.window.visible).toBe(false)
    platform.secondInstance(['Electron', '/lib/app', '--promptx-companion=/x', '--promptx-launch=launcher'])
    expect(platform.window.visible).toBe(true)
    platform.window.hide()
    platform.activate()
    expect(platform.window.visible).toBe(true)
  })

  it('gives up at once, without writing, when another companion took its lock over', async () => {
    const { platform, renderer, locks, root, host } = await boot()
    renderer.text = 'stale'
    renderer.ready()
    locks.lose()
    await expect(platform.exited).resolves.toBe(1)
    await sleep(20)
    expect(storedDraft(root)).toBeNull()
    expect(renderer.events('flush')).toEqual([])
    await until(() => host.bye !== undefined, 2000, 'disconnect')
    expect(host.bye).toBeNull()
  })
})

describe('configuration and appearance (S-03)', () => {
  it('sends the renderer a resolved config that follows the system for language and theme', async () => {
    const { platform, renderer, root } = await boot({ platform: { languages: ['zh-Hans-CN', 'en-US'], dark: true } })
    expect(platform.window.options.backgroundColor).toBe('#151517')
    const config = await renderer.invoke(IPC_CHANNELS.getConfig) as ResolvedConfig
    expect(config).toEqual({
      ...BASE_CONFIG, libraryDir: join(root, 'library'), dsh: { id: 1, profile: 'promptx-dev' }, resolvedLocale: 'zh', resolvedTheme: 'dark',
    })
  })

  it('relays input conversion switches to the mounted renderer without restarting the window', async () => {
    const { platform, host, renderer } = await boot()
    expect(await renderer.invoke(IPC_CHANNELS.getConfig)).toMatchObject({ convertMiddleDot: true, convertYen: true })
    const window = platform.window
    renderer.received.length = 0
    await host.peer.request('settings.update', { patch: { convertMiddleDot: false, convertYen: false } })
    await until(() => renderer.events('config').length === 1, 2000, 'input conversion config')
    expect(renderer.events('config')[0]).toMatchObject({ convertMiddleDot: false, convertYen: false })
    expect(platform.window).toBe(window)
    expect(window.destroyed).toBe(false)
    expect(await renderer.invoke(IPC_CHANNELS.getConfig)).toMatchObject({ convertMiddleDot: false, convertYen: false })
  })

  it('re-sends the config when the system theme changes, and only then', async () => {
    const { platform, host, renderer } = await boot({ platform: { dark: true } })
    await renderer.idle()
    renderer.received.length = 0
    host.state({})
    await sleep(20)
    expect(renderer.events('config')).toEqual([])
    platform.dark = false
    platform.themeUpdated()
    platform.themeUpdated()
    await renderer.idle()
    await until(() => renderer.events('config').length === 1, 2000, 'config event')
    expect(renderer.events('config')[0]).toMatchObject({ resolvedTheme: 'light', resolvedLocale: 'en' })
    expect(platform.window.background).toBe('#ffffff')
  })

  it('picks up a changed system language at the latest on the next show (S-03)', async () => {
    const { platform, renderer } = await boot()
    await renderer.idle()
    renderer.received.length = 0
    platform.languages = ['zh-TW']
    platform.shortcuts.press('Control+P')
    await until(() => renderer.events('config').length === 1, 2000, 'config event')
    expect(renderer.events('config')[0]).toMatchObject({ resolvedLocale: 'zh' })
    // 界面先拿到新配置，再收到 window.shown。
    await until(() => renderer.received.length >= 2, 2000, 'events')
    expect(renderer.received.slice(0, 2).map(item => item.event)).toEqual(['config', 'window.shown'])
  })

  it('applies an explicit dsh theme to nativeTheme and to the resolved config', async () => {
    const { platform, host, renderer } = await boot()
    host.state({ theme: 'dark', locale: 'en' })
    await until(() => platform.themeSource === 'dark', 2000, 'theme')
    await until(() => (renderer.events('config').at(-1) as ResolvedConfig | undefined)?.theme === 'dark', 2000, 'config event')
    expect(renderer.events('config').at(-1)).toMatchObject({ theme: 'dark', resolvedTheme: 'dark', resolvedLocale: 'en' })
    expect(platform.window.background).toBe('#151517')
  })

  it('rebinds the shortcut live when the dsh page saves a new combination (S-01, S-02)', async () => {
    const { platform, host } = await boot()
    await host.peer.request('settings.update', { patch: { globalShortcut: 'Control+Alt+Shift+F9' } })
    await until(() => (host.lastStatus() as CompanionStatus).shortcut?.accelerator === 'Control+Alt+Shift+F9', 2000, 'rebind')
    expect([...platform.shortcuts.registered.keys()]).toEqual(['Control+Alt+Shift+F9'])
    expect(platform.shortcuts.calls).toEqual(['register Control+P', 'unregister Control+P', 'register Control+Alt+Shift+F9'])
  })

  it('reports status only after boot, with the resolved locale, and again whenever the locale changes (F5)', async () => {
    const harness = start({ platform: { languages: ['zh-Hans-CN'] } })
    const host = await connect(harness)
    await sleep(20)
    // 连上了，但 app ready 之前还没有托盘和快捷键，系统语言也不保证读得到：不报。
    expect(statuses(host)).toEqual([])
    harness.platform.ready()
    await until(() => statuses(host).length > 0, 2000, 'first status')
    expect(host.lastStatus()).toMatchObject({ locale: 'zh' })
    // dsh 的语言设置改了。
    host.state({ locale: 'en' })
    await until(() => (host.lastStatus() as CompanionStatus).locale === 'en', 2000, 'en status')
    // 跟随系统时，系统语言改了，下一次呼出时核对出来，也要报。
    host.state({ locale: null })
    await until(() => (host.lastStatus() as CompanionStatus).locale === 'zh', 2000, 'zh status')
    harness.platform.languages = ['en-GB']
    harness.platform.shortcuts.press('Control+P')
    await until(() => (host.lastStatus() as CompanionStatus).locale === 'en', 2000, 'system language status')
  })

  it('rebuilds the tray menu in the new language', async () => {
    const { platform, host } = await boot({ dsh: { locale: 'en' } })
    await until(() => platform.tray?.statusLine().startsWith('● Running') === true, 2000, 'english tray')
    host.state({ locale: 'zh' })
    await until(() => platform.tray?.statusLine().startsWith('● 运行中') === true, 2000, 'chinese tray')
    expect(platform.tray?.statusLine()).toBe('● 运行中 · 全局快捷键已生效 · 运行时 44.10.2')
  })

  it('keeps the last language and theme of dsh while dsh is closed, also after a restart', async () => {
    const first = await boot()
    first.host.state({ locale: 'zh', theme: 'dark' })
    await until(() => first.platform.themeSource === 'dark', 2000, 'theme')
    first.host.close()
    await until(() => first.app.config?.dsh === null, 2000, 'offline')
    expect(first.app.config).toMatchObject({ locale: 'zh', theme: 'dark' })
    await first.app.shutdown('test', 0, null)
    const second = start()
    second.platform.ready()
    await until(() => second.platform.windows.length === 1, 2000, 'second boot')
    expect(second.platform.window.options.backgroundColor).toBe('#151517')
    expect(second.app.config).toMatchObject({ resolvedLocale: 'zh', resolvedTheme: 'dark' })
  })
})

describe('dsh coming and going (V0.1.10 design-spec 4.6)', () => {
  it('tells the renderer which dsh is current, with a new id for every change', async () => {
    const harness = start()
    harness.platform.ready()
    await until(() => harness.platform.windows.length === 1, 2000, 'window')
    const renderer = new FakeRenderer(harness.platform)
    const current = async () => (await renderer.invoke(IPC_CHANNELS.getConfig) as ResolvedConfig).dsh
    expect(await current()).toBeNull()
    const work = await connect(harness, 'work')
    await until(() => harness.app.config?.dsh?.id === 1, 2000, 'first')
    expect(await current()).toEqual({ id: 1, profile: 'work' })
    const home = await connect(harness, 'home')
    await sleep(20)
    expect(await current()).toEqual({ id: 1, profile: 'work' })
    work.close()
    await until(() => harness.app.config?.dsh?.id === 2, 2000, 'handover')
    expect(await current()).toEqual({ id: 2, profile: 'home' })
    home.close()
    await until(() => harness.app.config?.dsh === null, 2000, 'none')
    await renderer.idle()
    await until(() => renderer.events('config').length === 3, 2000, 'config events')
    expect(renderer.events('config').map(config => (config as ResolvedConfig).dsh)).toEqual([
      { id: 1, profile: 'work' }, { id: 2, profile: 'home' }, null,
    ])
    // 窗口、托盘、快捷键都不受影响。
    expect(harness.platform.windows).toHaveLength(1)
    expect(harness.platform.shortcuts.calls).toEqual(['register Control+P'])
    expect(harness.platform.exitCode).toBeNull()
  })

  it('answers agent requests with promptx/dsh/offline while no dsh is connected, and forwards them to the current one', async () => {
    const { host, renderer, app } = await boot()
    const texts: string[] = []
    host.peer.handle('library.suggestMetadata', ({ text }) => {
      texts.push(text)
      return { metadata: null }
    })
    host.peer.handle('optimize.state', () => ({ session: null }))
    host.peer.handle('optimize.start', () => {
      throw new PromptxError('promptx/optimize/no-model')
    })
    await expect(renderer.call('library.suggestMetadata', { text: '正文' })).resolves.toEqual({ ok: true, value: { metadata: null } })
    await expect(renderer.call('optimize.state', {})).resolves.toEqual({ ok: true, value: { session: null } })
    await expect(renderer.call('optimize.start', { text: 'x' })).resolves.toEqual({ ok: false, error: { code: 'promptx/optimize/no-model' } })
    expect(texts).toEqual(['正文'])
    host.close()
    await until(() => app.config?.dsh === null, 2000, 'offline')
    for (const method of ['library.suggestMetadata', 'optimize.start', 'optimize.state', 'optimize.clear']) {
      await expect(renderer.call(method, { text: 'x' })).resolves.toEqual({ ok: false, error: { code: 'promptx/dsh/offline' } })
    }
    // 不用 dsh 的请求照常。
    await expect(renderer.call('library.folders', { libraryDir: app.config?.libraryDir })).resolves.toMatchObject({ ok: true })
  })

  it('forwards optimize events of the current dsh to the renderer', async () => {
    const { host, renderer } = await boot()
    host.peer.notify('optimize.event', { type: 'session', session: null })
    await until(() => renderer.events('optimize.event').length === 1, 2000, 'event')
    expect(renderer.events('optimize.event')).toEqual([{ type: 'session', session: null }])
  })

  it('answers whether a title is taken', async () => {
    const { host, root } = await boot()
    writeEntry(root)
    await expect(host.peer.request('library.hasTitle', { title: 'A' })).resolves.toEqual({ exists: true })
    await expect(host.peer.request('library.hasTitle', { title: 'B' })).resolves.toEqual({ exists: false })
  })

  it('tells every dsh about changed settings, whoever changed them', async () => {
    const harness = await boot()
    const second = await connect(harness, 'home')
    await expect(harness.host.peer.request('settings.update', { patch: { convertYen: false } })).resolves.toEqual({ ok: true })
    await until(() => second.of('settings').length === 1 && harness.host.of('settings').length === 1, 2000, 'settings')
    expect((second.of('settings')[0] as CompanionSettings).config.convertYen).toBe(false)
    // runtimeSource 存在 dsh 那边，小程序不认识。
    await expect(harness.host.peer.request('settings.update', { patch: { runtimeSource: 'mirror' } as never })).resolves.toMatchObject({ ok: false })
  })
})

describe('library folder changes', () => {
  it('keeps a broken settings.json when dsh connects, until the user changes a setting (D1)', async () => {
    const root = join(tempDir(), 'dsh', 'promptx')
    mkdirSync(root, { recursive: true })
    writeFileSync(settingsPath(root), '{ "version": 1, "config": { "libraryDir": "/mine" ')
    const { host, app } = await boot()
    host.state({ theme: 'dark' })
    await until(() => app.config?.resolvedTheme === 'dark', 2000, 'dsh state in use')
    expect(readFileSync(settingsPath(root), 'utf8')).toContain('"/mine" ')
    await expect(host.peer.request('settings.update', { patch: { convertYen: false } })).resolves.toEqual({ ok: true })
    expect(readFileSync(`${settingsPath(root)}.bad`, 'utf8')).toContain('"/mine" ')
  })

  it('drops the index and tells the window before the new configuration arrives', async () => {
    const { host, renderer, root } = await boot()
    writeEntry(root)
    const list = async () => {
      const result = await renderer.call('library.list', { folder: { kind: 'all' }, scope: 'all', tag: null, query: '', refresh: false })
      return result.ok ? (result.value as { root: string; entries: { relPath: string }[] }) : null
    }
    expect((await list())?.entries.map(entry => entry.relPath)).toEqual(['a.md'])
    const other = join(tempDir(), 'other library')
    mkdirSync(other)
    writeFileSync(join(other, 'b.md'), ENTRY)
    await renderer.idle()
    renderer.received.length = 0
    await expect(host.peer.request('settings.update', { patch: { libraryDir: other } })).resolves.toEqual({ ok: true })
    // refresh 为 false 也要看到新库的内容：索引已经清掉了。
    const listed = await list()
    expect(listed?.root).toBe(other)
    expect(listed?.entries.map(entry => entry.relPath)).toEqual(['b.md'])
    await until(() => renderer.events('config').length === 1, 2000, 'config')
    expect(renderer.received.map(item => item.event)).toEqual(['library.changed', 'config'])
    expect(renderer.events('library.changed')).toEqual([{ libraryDir: other }])
    // 别的设置变了不算换库。
    await host.peer.request('settings.update', { patch: { confirmDelete: false } })
    await until(() => renderer.events('config').length === 2, 2000, 'second config')
    expect(renderer.events('library.changed')).toHaveLength(1)
  })

  it('refuses a folder that dsh uses for skills', async () => {
    const { host, app } = await boot()
    const skills = join(tempDir(), 'my skills')
    host.state({ skillDirs: [skills] })
    await sleep(20)
    await expect(host.peer.request('settings.update', { patch: { libraryDir: join(skills, 'prompts') } }))
      .resolves.toEqual({ ok: false, errors: { libraryDir: 'library-dir-skills' } })
    expect(app.config?.libraryDir).not.toContain('my skills')
  })
})

describe('showing and hiding (F-01, F-02, D10)', () => {
  it('toggles with the global shortcut even after the window loses focus', async () => {
    const { platform, renderer } = await boot()
    const window = platform.window
    platform.shortcuts.press('Control+P')
    expect(window.visible && window.focused).toBe(true)
    expect(platform.calls.slice(-2)).toEqual(['app.show', 'app.focus'])
    expect(window.calls.slice(-3)).toEqual(['workspaces:true:true', 'show', 'focus'])
    await until(() => window.calls.includes('workspaces:false:true'), 2000, 'workspace reset')
    await until(() => renderer.events('window.shown').length === 1, 2000, 'window.shown')

    await sleep(160)
    platform.shortcuts.press('Control+P')
    expect(window.visible).toBe(false)
    expect(platform.calls.at(-1)).toBe('app.hide')
    await until(() => renderer.events('window.hidden').length === 1, 2000, 'window.hidden')

    await sleep(160)
    platform.shortcuts.press('Control+P')
    window.blur()
    await sleep(160)
    expect(window.visible).toBe(true)
    expect(window.focused).toBe(false)
    expect(renderer.events('window.hidden')).toHaveLength(1)
    platform.shortcuts.press('Control+P')
    expect(window.visible).toBe(false)
    await until(() => renderer.events('window.hidden').length === 2, 2000, 'second window.hidden')
  })

  it('keeps visibleOnFullScreen on both workspace calls (TC-03)', async () => {
    const { platform } = await boot()
    platform.shortcuts.press('Control+P')
    await until(() => platform.window.calls.includes('workspaces:false:true'), 2000, 'workspace reset')
    const workspaceCalls = platform.window.calls.filter(call => call.startsWith('workspaces'))
    expect(workspaceCalls).toEqual(['workspaces:true:true', 'workspaces:false:true'])
  })

  it('places the first show on the cursor screen with the default size, later shows at the saved place', async () => {
    const { platform, host } = await boot()
    host.peer.notify('window.command', { command: 'show' })
    await until(() => platform.window.visible, 2000, 'show')
    expect(platform.window.bounds).toEqual(initialWindowBounds(WORK_AREA))

    const other = await boot({ prefs: { version: 1, window: { x: 300, y: 200, width: 900, height: 500 } } })
    other.host.peer.notify('window.command', { command: 'show' })
    await until(() => other.platform.window.visible, 2000, 'show')
    expect(other.platform.window.bounds).toEqual({ x: 300, y: 200, width: 900, height: 500 })
    expect(other.platform.window.options).toMatchObject({ width: 900, height: 500 })
  })

  it.each([
    { library: false, restoredWidth: 600 },
    { library: true, restoredWidth: 600 + 170 + 310 + 2 },
  ])('restores the editor width with chat closed on restart (library=$library)', async ({ library, restoredWidth }) => {
    const first = await boot()
    first.host.peer.notify('window.command', { command: 'show' })
    await until(() => first.platform.window.visible, 2000, 'first show')
    // 聊天栏在有限的屏幕空间里可能窄于配置里的 420 像素。
    const withChat = restoredWidth + 330
    await first.renderer.invoke(IPC_CHANNELS.windowSetWidth, withChat, 'left')
    first.renderer.send(IPC_CHANNELS.prefsSet, { editorWidth: 600, panes: { library, folderWidth: 170, listWidth: 310 } })

    await first.renderer.invoke(IPC_CHANNELS.windowHide)
    first.host.peer.notify('window.command', { command: 'show' })
    await until(() => first.platform.window.visible, 2000, 'show before restart')
    expect(first.platform.window.bounds.width).toBe(withChat)
    await first.app.shutdown('test-restart', 0, null)

    const restarted = await boot()
    expect(restarted.platform.window.options.width).toBe(restoredWidth)
    restarted.host.peer.notify('window.command', { command: 'show' })
    await until(() => restarted.platform.window.visible, 2000, 'show after restart')
    expect(restarted.platform.window.bounds.width).toBe(restoredWidth)
  })

  it('runs Host window commands and remembers one that came before the window existed', async () => {
    const started = start()
    const harness = { ...started, host: await connect(started) }
    harness.host.peer.notify('window.command', { command: 'show' })
    await sleep(20)
    harness.platform.ready()
    await until(() => harness.platform.windows[0]?.visible === true, 2000, 'pending show')
    harness.host.peer.notify('window.command', { command: 'hide' })
    await until(() => !harness.platform.window.visible, 2000, 'hide')
    harness.host.peer.notify('window.command', { command: 'toggle' })
    await until(() => harness.platform.window.visible, 2000, 'toggle')
    harness.platform.window.blur()
    harness.host.peer.notify('window.command', { command: 'toggle' })
    await until(() => harness.platform.window.focused, 2000, 'toggle refocuses an unfocused window')
    harness.host.peer.notify('window.command', { command: 'explode' } as never)
    await sleep(20)
    expect(harness.platform.window.visible).toBe(true)
  })

  it('opens the settings window on the Host settings command, also when it came before the window existed (V0.1.6 追加 3)', async () => {
    const started = start()
    const harness = { ...started, host: await connect(started) }
    harness.host.peer.notify('window.command', { command: 'settings' })
    await sleep(20)
    harness.platform.ready()
    await until(() => harness.platform.windows.some(window => window.options.page === 'settings' && window.visible), 2000, 'pending settings')
    expect(harness.platform.window.visible).toBe(true)
    // 小窗隐藏后再收到：先显示小窗，再打开设置窗口。
    await sleep(160)
    harness.platform.shortcuts.press('Control+P')
    expect(harness.platform.window.visible).toBe(false)
    harness.host.peer.notify('window.command', { command: 'settings' })
    await until(() => harness.platform.window.visible && settingsWindow(harness.platform).visible, 2000, 'settings after hide')
    expect(harness.platform.windows.filter(window => window.options.page === 'settings')).toHaveLength(1)
  })

  it('only hides on a system close (Alt+F4) and does not exit (TC-11)', async () => {
    const { platform } = await boot()
    platform.shortcuts.press('Control+P')
    platform.window.close()
    expect(platform.window.visible).toBe(false)
    expect(platform.window.destroyed).toBe(false)
    await sleep(30)
    expect(platform.exitCode).toBeNull()
  })

  it('keeps the main window visible after blur with a legacy hideOnBlur setting', async () => {
    const { platform } = await boot({ config: { hideOnBlur: true } })
    platform.shortcuts.press('Control+P')
    platform.window.blur()
    await sleep(160)
    expect(platform.window.visible).toBe(true)
    expect(platform.window.focused).toBe(false)
  })

  it('子窗切到外部应用时两个窗口保持显示，快捷键收起两个窗口', async () => {
    const { platform, renderer, root } = await boot({ config: { hideOnBlur: true } })
    writeEntry(root)
    platform.shortcuts.press('Control+P')
    await renderer.invoke(IPC_CHANNELS.entryEditorOpen, 'a.md')
    const child = platform.windows[1]
    if (child === undefined) throw new Error('missing child')
    platform.window.blur()
    await sleep(130)
    expect(platform.window.visible).toBe(true)
    expect(child.visible && child.focused).toBe(true)
    child.blur()
    await sleep(160)
    expect(platform.window.visible).toBe(true)
    expect(child.visible).toBe(true)
    expect(child.focused).toBe(false)
    platform.shortcuts.press('Control+P')
    expect(platform.window.visible).toBe(false)
    expect(child.visible).toBe(false)
  })

  it('reports visibility changes to the Host', async () => {
    const { platform, host } = await boot()
    platform.shortcuts.press('Control+P')
    await until(() => (host.lastStatus() as CompanionStatus).visible, 2000, 'visible status')
    platform.window.hide()
    await until(() => !(host.lastStatus() as CompanionStatus).visible, 2000, 'hidden status')
  })
})

function settingsData(root: string, config: Partial<AppConfig> = {}): SettingsData {
  return {
    config: { ...DEFAULT_APP_CONFIG, ...config },
    effectiveLibraryDir: join(root, 'library'),
    defaultLibraryDir: join(root, 'library'),
    defaultShortcut: expect.any(String) as string,
    defaultInstruction: { zh: expect.any(String) as string, en: expect.any(String) as string },
    platform: process.platform,
    hostVersion: '0.1.10',
    runtime: { version: '44.10.2' },
  }
}

function settingsWindow(platform: FakePlatform): FakeWindow {
  const window = platform.windows.find(item => item.options.page === 'settings')
  if (window === undefined) throw new Error('no settings window')
  return window
}

function settingsInvoke(platform: FakePlatform, channel: string, ...args: unknown[]): Promise<unknown> {
  return platform.ipc.invoke(settingsWindow(platform).sender, channel, ...args)
}

function lastSnapshot(window: FakeWindow): SettingsSnapshot {
  const sent = window.sent.filter(item => item.event === 'settings.state').at(-1)
  if (sent === undefined) throw new Error('no settings snapshot')
  return sent.payload as SettingsSnapshot
}

describe('tray menu (F-05)', () => {
  it('shows, hides, resets the position, and opens settings', async () => {
    const { platform, host } = await boot()
    let dshRequests = 0
    host.peer.handle('host.openSettings', () => {
      dshRequests++
      return { open: 'dsh://open', navigated: false }
    })
    platform.clickTray('toggle')
    expect(platform.window.visible).toBe(true)
    await until(() => platform.tray?.last?.items.some(item => item.kind === 'action' && item.label === 'Hide PromptX') === true, 2000, 'label')
    platform.window.setBounds({ x: 5000, y: 5000, width: 600, height: 400 })
    platform.clickTray('reset-position')
    expect(platform.window.bounds).toEqual(initialWindowBounds(WORK_AREA))
    // V0.1.6：「设置…」打开 PromptX 自己的设置窗口，不再唤起 dsh。小窗隐藏时先显示小窗。
    platform.window.hide()
    platform.clickTray('settings')
    expect(platform.window.visible).toBe(true)
    expect(platform.windows).toHaveLength(2)
    expect(settingsWindow(platform).options).toMatchObject({ page: 'settings', parent: platform.window, minWidth: 600, minHeight: 440 })
    expect(settingsWindow(platform).visible).toBe(true)
    await sleep(20)
    expect(platform.opened).toEqual([])
    expect(dshRequests).toBe(0)
  })

  it('restarts by itself after writing the draft, and stays hidden afterwards', async () => {
    const { platform, renderer, host, root } = await boot({
      platform: { argv: ['/Electron', '/lib/app', '--promptx-companion=/data', '--promptx-mode=normal', '--promptx-launch=launcher', '--no-sandbox'] },
    })
    renderer.text = '重启前的草稿'
    renderer.ready()
    platform.clickTray('restart')
    await expect(platform.exited).resolves.toBe(0)
    expect(storedDraft(root)?.text).toBe('重启前的草稿')
    expect(platform.relaunched).toEqual(['/lib/app', '--promptx-companion=/data', '--promptx-mode=normal', '--no-sandbox', '--promptx-launch=host'])
    expect(platform.calls.slice(-2)).toEqual(['relaunch', 'exit 0'])
    await until(() => host.bye !== undefined, 2000, 'bye')
    expect(host.bye).toBe('restart')
    expect(relaunchArgs(['/Electron', '/lib/app'])).toEqual(['/lib/app', '--promptx-launch=host'])
  })

  it('quits for good: the draft is written, dsh is told not to start it again', async () => {
    const { platform, renderer, host, root, locks } = await boot()
    renderer.text = '退出前的草稿'
    renderer.ready()
    platform.clickTray('quit')
    await expect(platform.exited).resolves.toBe(0)
    expect(storedDraft(root)?.text).toBe('退出前的草稿')
    expect(platform.relaunched).toBeNull()
    await until(() => host.bye !== undefined, 2000, 'bye')
    expect(host.bye).toBe('user-quit')
    expect(readdirSync(runFiles(root).dir)).toEqual([])
    expect(locks).toMatchObject({ taken: 1, released: 1 })
  })

  it('shows the shortcut next to Show/Hide and warns in the first line when it is not active', async () => {
    const { platform } = await boot()
    await until(() => platform.tray?.last !== undefined, 2000, 'tray')
    const toggle = platform.tray?.last?.items.find(item => item.kind === 'action' && item.action === 'toggle')
    expect(toggle).toMatchObject({ label: 'Show PromptX', accelerator: 'Control+P' })
    expect(platform.tray?.last?.icon).toBe('normal')
  })
})

describe('renderer requests over IPC (5.3, 9)', () => {
  it('refuses requests from any other webContents', async () => {
    const { platform } = await boot()
    await expect(platform.ipc.invoke({ id: 'devtools' }, IPC_CHANNELS.call, 'draft.load', {})).rejects.toThrow('untrusted sender')
    await expect(platform.ipc.invoke({ id: 'devtools' }, IPC_CHANNELS.windowCopyAndHide, 'x')).rejects.toThrow('untrusted sender')
  })

  it('answers data requests itself and returns BridgeResults', async () => {
    const { renderer } = await boot()
    await expect(renderer.call('draft.load', {})).resolves.toEqual({ ok: true, value: { record: null } })
    await expect(renderer.call('library.read', { relPath: 'a.md' })).resolves.toMatchObject({ ok: false, error: { code: 'promptx/library/not-found' } })
    await expect(renderer.call('library.read', { relPath: 5 })).resolves.toEqual({ ok: false, error: { code: 'promptx/internal', detail: 'invalid parameter: relPath' } })
    for (const method of ['hello', 'settings.update', 'entryDraft.save', 'host.openSettings']) {
      await expect(renderer.call(method, {})).resolves.toEqual({ ok: false, error: { code: 'promptx/internal', detail: 'invalid arguments' } })
    }
  })

  it('never lets an unreadable draft be overwritten, not even on exit', async () => {
    const root = join(tempDir(), 'dsh', 'promptx')
    mkdirSync(join(root, 'drafts'), { recursive: true })
    writeFileSync(join(root, 'drafts', 'main.json'), '{ damaged')
    const { renderer, platform } = await boot()
    await expect(renderer.call('draft.load', {})).resolves.toEqual({ ok: false, error: { code: 'promptx/draft/unreadable', detail: 'malformed-medium' } })
    await expect(renderer.call('draft.save', { text: '', selection: null, binding: null })).resolves.toMatchObject({ ok: false, error: { code: 'promptx/draft/unreadable' } })
    renderer.text = 'must not be written'
    renderer.ready()
    platform.clickTray('quit')
    await platform.exited
    expect(readFileSync(join(root, 'drafts', 'main.json'), 'utf8')).toBe('{ damaged')
  })

  it('copy-and-hide writes and verifies the clipboard, then hides (F-03)', async () => {
    const { platform, renderer } = await boot()
    platform.shortcuts.press('Control+P')
    const text = '  # 标题\n\n- 列表\n    - 缩进\n\n'
    await expect(renderer.invoke(IPC_CHANNELS.windowCopyAndHide, text)).resolves.toEqual({ ok: true, value: null })
    expect(platform.clipboard.text).toBe(text)
    expect(platform.window.visible).toBe(false)
    expect(platform.calls.at(-1)).toBe('app.hide')
  })

  it('keeps the window when the clipboard write fails', async () => {
    const { platform, renderer } = await boot()
    platform.shortcuts.press('Control+P')
    platform.clipboard.failWrite = true
    await expect(renderer.invoke(IPC_CHANNELS.windowCopyAndHide, 'x')).resolves.toEqual({
      ok: false,
      error: { code: 'promptx/clipboard/write-failed', detail: 'clipboard busy' },
    })
    expect(platform.window.visible).toBe(true)
  })

  it('copyText writes the clipboard without hiding (COV-09)', async () => {
    const { platform, renderer } = await boot()
    platform.shortcuts.press('Control+P')
    await expect(renderer.invoke(IPC_CHANNELS.windowCopyText, '候选')).resolves.toEqual({ ok: true, value: null })
    expect(platform.clipboard.text).toBe('候选')
    expect(platform.window.visible).toBe(true)
  })

  it('opens the settings window from the main window instead of dsh (V0.1.6)', async () => {
    const { platform, host, renderer } = await boot()
    let dshRequests = 0
    host.peer.handle('host.openSettings', () => {
      dshRequests++
      return { open: 'dsh://open', navigated: true }
    })
    platform.shortcuts.press('Control+P')
    await expect(renderer.invoke(IPC_CHANNELS.windowOpenSettings)).resolves.toEqual({ ok: true, value: null })
    expect(platform.window.visible).toBe(true)
    expect(settingsWindow(platform).visible && settingsWindow(platform).focused).toBe(true)
    expect(dshRequests).toBe(0)
    expect(platform.opened).toEqual([])
  })

  it('reads bounds, sets the width and follows the minimum width of the open panes (COV-13)', async () => {
    const { platform, renderer } = await boot()
    renderer.send(IPC_CHANNELS.windowSetMinWidth, 1100)
    expect(platform.window.minimum).toEqual({ width: 1100, height: 360 })
    expect(platform.window.bounds.width).toBe(1100)
    renderer.send(IPC_CHANNELS.windowSetMinWidth, 5000)
    expect(platform.window.minimum).toEqual({ width: WORK_AREA.width, height: 360 })
    renderer.send(IPC_CHANNELS.windowSetMinWidth, 0)
    expect(platform.window.minimum).toEqual({ width: 520, height: 360 })
    const bounds = await renderer.invoke(IPC_CHANNELS.windowSetWidth, 900, 'right')
    expect(bounds).toMatchObject({ width: 900, workArea: WORK_AREA })
    await expect(renderer.invoke(IPC_CHANNELS.windowGetBounds)).resolves.toEqual({ ...platform.window.bounds, workArea: WORK_AREA })
  })

  it('stores panes from the renderer and the window position from dragging (7.6)', async () => {
    const { app, platform, renderer, paths } = await boot()
    platform.shortcuts.press('Control+P')
    renderer.send(IPC_CHANNELS.prefsSet, { panes: { library: true, listWidth: 280 } })
    platform.window.moveTo(222, 111)
    await app.shutdown('test', 0, null)
    const prefs = JSON.parse(readFileSync(paths.prefs, 'utf8')) as { window: { x: number; y: number }; panes: { library: boolean; listWidth: number } }
    expect(prefs.window).toMatchObject({ x: 222, y: 111 })
    expect(prefs.panes).toMatchObject({ library: true, listWidth: 280 })
    await expect(renderer.invoke(IPC_CHANNELS.prefsGet)).resolves.toMatchObject({ panes: { library: true } })
  })
})

describe('settings window (V0.1.6)', () => {
  async function openSettings(options: StartOptions = {}) {
    const harness = await boot(options)
    // RpcPeer 不允许重复登记处理函数：用例要换回复时改这个变量。
    let dsh: () => { open: string | null; navigated: boolean } = () => ({ open: null, navigated: false })
    harness.host.peer.handle('host.openSettings', () => dsh())
    harness.platform.shortcuts.press('Control+P')
    await expect(harness.renderer.invoke(IPC_CHANNELS.windowOpenSettings)).resolves.toEqual({ ok: true, value: null })
    const child = settingsWindow(harness.platform)
    await until(() => child.sent.some(item => item.event === 'settings.state' && (item.payload as SettingsSnapshot).data !== null), 2000, 'snapshot')
    return {
      ...harness, child,
      setDsh: (next: typeof dsh) => { dsh = next },
    }
  }

  it('opens one child window over the main window and pushes the data, the shortcut status and the versions', async () => {
    const { platform, renderer, child, root } = await openSettings()
    expect(child.calls).toContain('setBounds')
    const { x, y, width, height } = child.bounds
    expect(x >= WORK_AREA.x && y >= WORK_AREA.y).toBe(true)
    expect(x + width <= WORK_AREA.x + WORK_AREA.width && y + height <= WORK_AREA.y + WORK_AREA.height).toBe(true)
    expect(lastSnapshot(child)).toMatchObject({
      data: settingsData(root),
      error: null,
      electronVersion: '44.10.2',
      autostart: { supported: true, enabled: false },
      section: { seq: 0, section: 'shortcuts' },
      shortcut: { accelerator: 'Control+P', registered: true },
      config: { resolvedLocale: 'en' },
    })
    expect(child.calls).toContain('title PromptX Settings')
    const state = settingsInvoke(platform, IPC_CHANNELS.settingsGetState)
    await expect(state).resolves.toMatchObject({ ok: true, value: { data: settingsData(root) } })
    // 再打开不新建窗口，按入口切分区。
    await renderer.invoke(IPC_CHANNELS.windowOpenSettings, 'library')
    expect(platform.windows.filter(window => window.options.page === 'settings')).toHaveLength(1)
    expect(lastSnapshot(child).section).toEqual({ seq: 1, section: 'library' })
    await renderer.invoke(IPC_CHANNELS.windowOpenSettings)
    expect(lastSnapshot(child).section).toEqual({ seq: 1, section: 'library' })
  })

  it('closes back to the main window, closes with it, and does not come back on the next show', async () => {
    const { app, platform, renderer, child } = await openSettings()
    await settingsInvoke(platform, IPC_CHANNELS.settingsClose)
    expect(child.visible).toBe(false)
    expect(platform.window.focused).toBe(true)
    // 系统发起的关闭只隐藏，窗口留着下次直接显示。
    await renderer.invoke(IPC_CHANNELS.windowOpenSettings)
    child.close()
    expect(child.visible).toBe(false)
    expect(child.destroyed).toBe(false)
    // 主窗口隐藏时一起关闭；再呼出时焦点在主窗口，设置窗口不跟着回来。
    await renderer.invoke(IPC_CHANNELS.windowOpenSettings)
    await sleep(160)
    platform.shortcuts.press('Control+P')
    expect(platform.window.visible).toBe(false)
    expect(child.visible).toBe(false)
    await sleep(160)
    platform.shortcuts.press('Control+P')
    expect(platform.window.visible).toBe(true)
    expect(child.visible).toBe(false)
    await app.shutdown('test', 0, null)
    expect(child.destroyed).toBe(true)
  })

  it('applies valid patches, refreshes on changes from dsh, and refuses other senders and bad patches', async () => {
    const { platform, host, renderer, child, root } = await openSettings()
    const accepted = settingsInvoke(platform, IPC_CHANNELS.settingsUpdate, { convertYen: false })
    await expect(accepted).resolves.toEqual({ ok: true, value: { ok: true } })
    const stored = readFileSync(settingsPath(root), 'utf8')
    expect((JSON.parse(stored) as { config: AppConfig }).config.convertYen).toBe(false)
    for (const bad of [null, [], {}, { convertYen: 'no' }, { unknownField: true }, { libraryDir: 42 }, { runtimeSource: 'mirror' }]) {
      await expect(settingsInvoke(platform, IPC_CHANNELS.settingsUpdate, bad)).resolves.toEqual({
        ok: false, error: { code: 'promptx/internal', detail: 'invalid arguments' },
      })
    }
    expect(readFileSync(settingsPath(root), 'utf8')).toBe(stored)
    // 主窗口的 webContents 不能用设置窗口的通道。
    await expect(renderer.invoke(IPC_CHANNELS.settingsUpdate, { convertYen: true })).rejects.toThrow('untrusted sender')
    await expect(renderer.invoke(IPC_CHANNELS.settingsChooseLibraryDir)).rejects.toThrow('untrusted sender')
    await expect(renderer.invoke(IPC_CHANNELS.settingsSetAutostart, true)).rejects.toThrow('untrusted sender')
    // dsh 页面改的：设置窗口重新取一次。
    await host.peer.request('settings.update', { patch: { confirmDelete: false } })
    await until(() => lastSnapshot(child).data?.config.confirmDelete === false, 2000, 'refresh after a change from dsh')
    // 不合法的值：字段错误原样交给页面。
    await expect(settingsInvoke(platform, IPC_CHANNELS.settingsUpdate, { libraryDir: join(tempDir(), 'dsh', 'sessions') })).resolves.toEqual({
      ok: true, value: { ok: false, errors: { libraryDir: 'library-dir-reserved' } },
    })
  })

  it('answers an update only after pushing a snapshot read after the write (V0.1.6 追加 2)', async () => {
    const { platform, child } = await openSettings()
    const sentBefore = child.sent.length
    const answered = settingsInvoke(platform, IPC_CHANNELS.settingsUpdate, { convertMiddleDot: false })
    await expect(answered).resolves.toEqual({ ok: true, value: { ok: true } })
    // 回复到达时，最新的快照已经推出去，而且是写入之后取的。
    const pushed = child.sent.slice(sentBefore).filter(item => item.event === 'settings.state')
    expect(pushed.length).toBeGreaterThan(0)
    expect(lastSnapshot(child).data?.config.convertMiddleDot).toBe(false)
  })

  it('reports a fetch failure in the snapshot and keeps the window', async () => {
    const platform = new FakePlatform()
    const manager = new SettingsWindowManager({
      platform,
      parent: new FakeWindow({ width: 980, height: 600, backgroundColor: '#ffffff' }),
      config: () => null,
      shortcut: () => null,
      request: () => Promise.reject(new PromptxError('promptx/settings/unavailable')),
      openInDsh: () => Promise.resolve({ ok: true, value: { navigated: false } }),
      autostart: { state: () => ({ supported: false, enabled: false }), set: () => {} },
      logger: new MemoryLogger(),
    })
    manager.open()
    const child = settingsWindow(platform)
    await until(() => child.sent.some(item => item.event === 'settings.state' && (item.payload as SettingsSnapshot).error !== null), 2000, 'error')
    expect(lastSnapshot(child)).toMatchObject({ data: null, error: { code: 'promptx/settings/unavailable' } })
    expect(child.visible).toBe(true)
    manager.dispose()
  })

  it('switches the login item on and off through the LaunchAgent file (V0.1.10 design-spec 7)', async () => {
    const { platform, child, root } = await openSettings()
    // 启动入口还没有写过：登录时没有东西可以运行，打不开。
    await expect(settingsInvoke(platform, IPC_CHANNELS.settingsSetAutostart, true)).resolves.toEqual({ ok: false, error: { code: 'promptx/settings/unavailable' } })
    mkdirSync(join(root, 'PromptX for dsh.app', 'Contents', 'MacOS'), { recursive: true })
    writeFileSync(join(root, 'PromptX for dsh.app', 'Contents', 'MacOS', 'promptx'), '#!/bin/sh\n')
    await expect(settingsInvoke(platform, IPC_CHANNELS.settingsSetAutostart, true)).resolves.toEqual({ ok: true, value: null })
    expect(lastSnapshot(child).autostart).toEqual({ supported: true, enabled: true })
    const agents = join(tempDir(), 'Library', 'LaunchAgents')
    expect(readdirSync(agents)).toHaveLength(1)
    await expect(settingsInvoke(platform, IPC_CHANNELS.settingsSetAutostart, 'yes')).resolves.toMatchObject({ ok: false, error: { detail: 'invalid arguments' } })
    await expect(settingsInvoke(platform, IPC_CHANNELS.settingsSetAutostart, false)).resolves.toEqual({ ok: true, value: null })
    expect(lastSnapshot(child).autostart).toEqual({ supported: true, enabled: false })
    expect(readdirSync(agents)).toEqual([])
  })

  it('does not offer the login item outside macOS', async () => {
    const { platform, child } = await openSettings({ platform: { platform: 'linux' } })
    expect(lastSnapshot(child).autostart).toEqual({ supported: false, enabled: false })
    await expect(settingsInvoke(platform, IPC_CHANNELS.settingsSetAutostart, true)).resolves.toMatchObject({ ok: false })
  })

  it('records the global shortcut instead of toggling while the settings window records one', async () => {
    const { platform, renderer, child } = await openSettings()
    // 只认设置窗口发来的录制状态。
    renderer.send(IPC_CHANNELS.settingsRecording, true)
    platform.ipc.send(child.sender, IPC_CHANNELS.settingsRecording, true)
    await sleep(160)
    platform.shortcuts.press('Control+P')
    expect(platform.window.visible).toBe(true)
    expect(child.sent.filter(item => item.event === 'settings.shortcutPressed').map(item => item.payload)).toEqual([{ accelerator: 'Control+P' }])
    platform.ipc.send(child.sender, IPC_CHANNELS.settingsRecording, false)
    await sleep(160)
    platform.shortcuts.press('Control+P')
    expect(platform.window.visible).toBe(false)
  })

  it('chooses and opens the library folder through the platform, never using a path from the page', async () => {
    const { platform, child, logger, root } = await openSettings()
    platform.chooseDirectoryAnswer = '/Users/me/Prompts'
    await expect(settingsInvoke(platform, IPC_CHANNELS.settingsChooseLibraryDir)).resolves.toEqual({ ok: true, value: '/Users/me/Prompts' })
    expect(platform.chosen.at(-1)).toMatchObject({ window: child, options: { title: 'Choose the prompt library folder', defaultPath: join(root, 'library') } })
    platform.chooseDirectoryAnswer = null
    await expect(settingsInvoke(platform, IPC_CHANNELS.settingsChooseLibraryDir)).resolves.toEqual({ ok: true, value: null })
    // 打开的目录是主进程算出的生效库目录，页面传来的参数一律不用。
    await expect(settingsInvoke(platform, IPC_CHANNELS.settingsOpenLibraryDir, '/etc')).resolves.toEqual({ ok: true, value: null })
    expect(platform.openedPaths).toEqual([join(root, 'library')])
    platform.openPathFails = true
    await expect(settingsInvoke(platform, IPC_CHANNELS.settingsOpenLibraryDir)).resolves.toEqual({ ok: false, error: { code: 'promptx/library/unavailable' } })
    expect(JSON.stringify(logger.entries).includes(root)).toBe(false)
  })

  it('opens dsh from the About section: dsh://open hides at once; a page that navigated hides after a moment; failures keep the window', async () => {
    const { platform, renderer, child, setDsh, host, app } = await openSettings()
    const replies = [{ open: 'dsh://open', navigated: true }, { open: null, navigated: true }]
    setDsh(() => replies.shift() ?? { open: null, navigated: false })
    await expect(settingsInvoke(platform, IPC_CHANNELS.settingsOpenInDsh)).resolves.toEqual({ ok: true, value: { navigated: true } })
    expect(platform.opened).toEqual(['dsh://open'])
    expect(platform.window.visible).toBe(false)
    expect(child.visible).toBe(false)

    await sleep(160)
    platform.shortcuts.press('Control+P')
    await renderer.invoke(IPC_CHANNELS.windowOpenSettings)
    await expect(settingsInvoke(platform, IPC_CHANNELS.settingsOpenInDsh)).resolves.toEqual({ ok: true, value: { navigated: true } })
    expect(platform.window.visible).toBe(true)
    await until(() => !platform.window.visible, 2000, 'delayed hide')
    expect(platform.opened).toEqual(['dsh://open'])

    setDsh(() => {
      throw new PromptxError('promptx/settings/unavailable')
    })
    await sleep(160)
    platform.shortcuts.press('Control+P')
    await renderer.invoke(IPC_CHANNELS.windowOpenSettings)
    await expect(settingsInvoke(platform, IPC_CHANNELS.settingsOpenInDsh)).resolves.toEqual({ ok: false, error: { code: 'promptx/settings/unavailable' } })
    expect(platform.window.visible).toBe(true)
    host.close()
    await until(() => app.config?.dsh === null, 2000, 'offline')
    await expect(settingsInvoke(platform, IPC_CHANNELS.settingsOpenInDsh)).resolves.toEqual({ ok: false, error: { code: 'promptx/dsh/offline' } })
    expect(platform.window.visible).toBe(true)
  })

  it('runs the e2e settings round trip: open, read, toggle the yen conversion and put it back', async () => {
    const { platform, host } = await boot({ mode: 'e2e' })
    // 扮演设置页：窗口建好后来取一次快照。
    const create = platform.createWindow.bind(platform)
    platform.createWindow = (options) => {
      const window = create(options)
      if (options.page === 'settings') {
        setTimeout(() => {
          platform.ipc.invoke((window as FakeWindow).sender, IPC_CHANNELS.settingsGetState).catch(() => {})
        }, 10)
      }
      return window
    }
    const result: E2eResult = await host.peer.request('e2e.run', { action: 'settings' })
    expect(result).toMatchObject({ ok: true, data: { windowCreated: true, stateRequested: true, toggled: true, reverted: true } })
    expect(host.of('settings').map(settings => (settings as CompanionSettings).config.convertYen)).toEqual([false, true])
    expect(settingsWindow(platform).visible).toBe(false)
  })
})

describe('writing the draft before exit (S07, V0.1.10 design-spec 4.7)', () => {
  it('条目恢复写入失败时，仍等待主草稿flush完成后才退出', async () => {
    const { platform, host, renderer, root } = await boot()
    writeEntry(root)
    await renderer.invoke(IPC_CHANNELS.entryEditorOpen, 'a.md')
    const child = platform.windows[1]
    if (child === undefined) throw new Error('missing child')
    const state = await platform.ipc.invoke(child.sender, IPC_CHANNELS.entryEditorGetState) as {
      ok: true
      value: { generation: number }
    }
    child.onSend = (event, payload) => {
      if (event !== 'entryEditor.state') return
      const snapshot = payload as EntryEditorSnapshot
      if (snapshot.freezeId !== null) {
        platform.ipc.send(child.sender, IPC_CHANNELS.entryEditorPrepared,
          snapshot.freezeId, snapshot.generation, snapshot.text, snapshot.selection ?? { anchor: 0, head: 0 })
      }
    }
    platform.ipc.send(child.sender, IPC_CHANNELS.entryEditorUpdate, '未保存条目', { anchor: 0, head: 0 }, state.value.generation)
    // 条目草稿的位置被一个目录占着：写不进去。
    await until(() => storedDraft(root, 'entry') !== null, 2000, 'entry draft')
    rmSync(join(root, 'drafts', 'entry.json'))
    mkdirSync(join(root, 'drafts', 'entry.json'))
    renderer.text = '必须保留的主草稿'
    renderer.ready()
    await expect(host.peer.request('shutdown', { reason: 'update' })).resolves.toEqual({})
    await expect(platform.exited).resolves.toBe(0)
    expect(renderer.saves).toContain('必须保留的主草稿')
    expect(storedDraft(root)?.text).toBe('必须保留的主草稿')
    // 退出前又试写了一次条目，它的临时文件写不进去之后自己删掉。
    await until(() => readdirSync(join(root, 'drafts')).length === 2, 2000, 'temporary file removed')
  })

  it('writes the unsaved entry of the entry editor before exit', async () => {
    const { platform, host, renderer, root } = await boot()
    writeEntry(root)
    await renderer.invoke(IPC_CHANNELS.entryEditorOpen, 'a.md')
    const child = platform.windows[1]
    if (child === undefined) throw new Error('missing child')
    const opened = await platform.ipc.invoke(child.sender, IPC_CHANNELS.entryEditorGetState) as { ok: true; value: { generation: number } }
    child.onSend = (event, payload) => {
      const snapshot = payload as EntryEditorSnapshot
      if (event !== 'entryEditor.state' || snapshot.freezeId === null) return
      platform.ipc.send(child.sender, IPC_CHANNELS.entryEditorPrepared, snapshot.freezeId, snapshot.generation, '最后一刻的条目', { anchor: 0, head: 0 })
    }
    platform.ipc.send(child.sender, IPC_CHANNELS.entryEditorUpdate, '未保存条目', { anchor: 0, head: 0 }, opened.value.generation)
    await host.peer.request('shutdown', { reason: 'update' })
    await platform.exited
    expect(storedDraft(root, 'entry')?.text).toBe('最后一刻的条目')
    expect(readFileSync(join(root, 'library', 'a.md'), 'utf8')).toBe(ENTRY)
  })

  it.each(['update', 'restart', 'runtime-delete'] as const)('on a %s shutdown the draft is on disk before the reply, then it says bye and exits 0', async (reason) => {
    const { platform, host, renderer, root, locks } = await boot()
    renderer.text = 'latest draft'
    renderer.ready()
    const atReply = await host.peer.request('shutdown', { reason }).then(() => storedDraft(root)?.text)
    expect(atReply).toBe('latest draft')
    await expect(platform.exited).resolves.toBe(0)
    expect(renderer.events('flush')).toEqual([{ id: 1 }])
    await until(() => host.bye !== undefined, 2000, 'bye')
    expect(host.bye).toBe(reason)
    expect(readDiscovery(root)).toBeNull()
    expect(locks.released).toBe(1)
    // 重新启动由请它退出的 dsh 负责。
    expect(platform.relaunched).toBeNull()
  })

  it('has a save that was still being written on disk when the process exits, even if the flush timed out', async () => {
    const { platform, renderer, root, app } = await boot()
    renderer.answerFlush = false
    renderer.ready()
    await renderer.call('draft.load', {})
    // 一批排着队的写入，退出时肯定还没写完。
    const saves = Array.from({ length: 30 }, (_, index) => renderer.call('draft.save', { text: `${index} ${'x'.repeat(100_000)}`, selection: null, binding: null }))
    await sleep(1)
    let atExit = ''
    const exit = platform.exit.bind(platform)
    platform.exit = (code) => {
      atExit = storedDraft(root)?.text ?? ''
      exit(code)
    }
    await app.shutdown('test', 0, 1)
    expect(atExit.startsWith('29 ')).toBe(true)
    await Promise.all(saves)
  })

  it('writes pending saves synchronously when the main process crashes, and says no reason to dsh', async () => {
    const { platform, renderer, root, app, host } = await boot()
    await renderer.call('draft.load', {})
    const saves = [1, 2, 3].map(index => renderer.call('draft.save', { text: `draft ${index}`, selection: null, binding: null }))
    await sleep(0)
    app.crash(1)
    expect(platform.exitCode).toBe(1)
    expect(storedDraft(root)?.text).toBe('draft 3')
    expect(readDiscovery(root)).toBeNull()
    await until(() => host.bye !== undefined, 2000, 'disconnect')
    expect(host.bye).toBeNull()
    await Promise.all(saves)
  })

  it.each([
    ['crash', 1, (h: Harness) => { h.app.crash(1) }],
    ['a fatal main page', 3, (h: Harness) => { h.app.shutdown('renderer-crashed', 3, null, null).catch(() => {}) }],
    ['a quit while the entry page does not answer', 0, (h: Harness) => { h.platform.clickTray('quit') }],
  ] as const)('writes entry text already received from the entry editor on %s (D3)', async (_label, code, exit) => {
    const harness = await boot({ timings: { flushMs: 100 } })
    const { platform, renderer, root } = harness
    // 没有 dsh：退出时不用等它收完 bye，更没有机会等到那次写入。
    harness.host.close()
    await sleep(20)
    writeEntry(root)
    await renderer.invoke(IPC_CHANNELS.entryEditorOpen, 'a.md')
    const child = platform.windows[1]
    if (child === undefined) throw new Error('missing child')
    const opened = await platform.ipc.invoke(child.sender, IPC_CHANNELS.entryEditorGetState) as { ok: true; value: { generation: number } }
    const type = (text: string) => {
      platform.ipc.send(child.sender, IPC_CHANNELS.entryEditorUpdate, text, { anchor: 0, head: 0 }, opened.value.generation)
    }
    let atExit: string | undefined
    const realExit = platform.exit.bind(platform)
    platform.exit = (value) => {
      atExit = storedDraft(root, 'entry')?.text
      realExit(value)
    }
    // 第一次的保存还在写时又打了字：不能等它，也不能只写它。
    platform.clickTray('toggle')
    expect(platform.window.visible).toBe(true)
    type(`旧的 ${'x'.repeat(200_000)}`)
    platform.clickTray('toggle')
    type('退出前最后打的字')
    exit(harness)
    await expect(platform.exited).resolves.toBe(code)
    expect(atExit).toBe('退出前最后打的字')
    await sleep(50)
    expect(storedDraft(root, 'entry')?.text).toBe('退出前最后打的字')
  })

  it('finishes a library save that is under way before exiting', async () => {
    const { platform, renderer, root } = await boot()
    const saving = renderer.call('library.save', { text: '# 刚点了保存\n', binding: null, folder: null, mode: 'normal', requestId: 'r1' })
    platform.clickTray('quit')
    await platform.exited
    expect(readdirSync(join(root, 'library')).filter(name => name.endsWith('.md'))).toHaveLength(1)
    await expect(saving).resolves.toMatchObject({ ok: true })
  })

  it('replies at once when the renderer has no draft loaded yet', async () => {
    const { platform, host, renderer } = await boot()
    await expect(host.peer.request('shutdown', { reason: 'update' })).resolves.toEqual({})
    await expect(platform.exited).resolves.toBe(0)
    expect(renderer.events('flush')).toEqual([])
  })

  it('does not let a stuck renderer hold the exit for longer than the flush limit', async () => {
    const { platform, host, renderer } = await boot()
    renderer.answerFlush = false
    renderer.ready()
    const started = Date.now()
    await expect(host.peer.request('shutdown', { reason: 'update' })).resolves.toEqual({})
    expect(Date.now() - started).toBeGreaterThanOrEqual(250)
    await expect(platform.exited).resolves.toBe(0)
  })

  it('keeps running when dsh disconnects', async () => {
    const { platform, host, renderer, app } = await boot()
    renderer.ready()
    host.close()
    await until(() => app.config?.dsh === null, 2000, 'offline')
    await sleep(100)
    expect(platform.exitCode).toBeNull()
    expect(renderer.events('flush')).toEqual([])
  })

  it('intercepts before-quit, writes the draft back, then exits', async () => {
    const { platform, renderer, root, host } = await boot()
    renderer.text = '注销前'
    renderer.ready()
    expect(platform.beforeQuit()).toBe(true)
    // 收尾期间再来一次也要拦：放行的话 Electron 会直接关窗退出，后面的步骤都不执行。
    expect(platform.beforeQuit()).toBe(true)
    await expect(platform.exited).resolves.toBe(0)
    expect(renderer.events('flush')).toHaveLength(1)
    expect(storedDraft(root)?.text).toBe('注销前')
    await until(() => host.bye !== undefined, 2000, 'bye')
    expect(host.bye).toBe('shutdown')
  })

  it('writes the draft and exits on SIGTERM', async () => {
    const { platform, renderer, root, host } = await boot()
    renderer.text = 'SIGTERM 之前'
    renderer.ready()
    platform.signal('SIGTERM')
    await expect(platform.exited).resolves.toBe(0)
    expect(storedDraft(root)?.text).toBe('SIGTERM 之前')
    await until(() => host.bye !== undefined, 2000, 'bye')
    expect(host.bye).toBe('shutdown')
  })

  it('releases the shortcut and its lock, removes the tray and stops every timer on exit', async () => {
    const { app, platform, paths } = await boot()
    const lock = shortcutLockPath(paths.locksDir, physicalShortcutKey('Control+P', 'darwin') ?? '')
    expect(existsSync(lock)).toBe(true)
    await app.shutdown('test', 0, null)
    expect(platform.shortcuts.registered.size).toBe(0)
    expect(platform.shortcuts.calls.at(-1)).toBe('unregisterAll')
    expect(existsSync(lock)).toBe(false)
    expect(readdirSync(paths.locksDir)).toEqual([])
    expect(platform.tray?.destroyed).toBe(true)
    expect(platform.exitCode).toBe(0)
  })

  it('runs the exit steps once even when several exit paths arrive together', async () => {
    const { app, platform, host } = await boot()
    platform.signal('SIGTERM')
    host.close()
    await app.shutdown('again', 5, null)
    await sleep(20)
    expect(platform.calls.filter(call => call.startsWith('exit'))).toEqual(['exit 0'])
  })
})

describe('renderer crashes (S14, design-spec 5.4)', () => {
  it('reloads after a crash, shows the error icon until ready, and exits 3 on a second crash within 30 s', async () => {
    const { platform, renderer, host } = await boot()
    renderer.ready()
    platform.window.rendererGone('crashed')
    expect(platform.window.calls).toContain('reload')
    await until(() => platform.tray?.last?.icon === 'error', 2000, 'error icon')
    renderer.ready()
    await until(() => platform.tray?.last?.icon === 'normal', 2000, 'normal icon')
    expect(platform.exitCode).toBeNull()
    platform.window.rendererGone('oom')
    await expect(platform.exited).resolves.toBe(3)
    // 不说原因：dsh 按重启策略再启动一个。
    await until(() => host.bye !== undefined, 2000, 'disconnect')
    expect(host.bye).toBeNull()
  })

  it('ignores a clean exit of the renderer', async () => {
    const { platform } = await boot()
    platform.window.rendererGone('clean-exit')
    await sleep(20)
    expect(platform.window.calls).not.toContain('reload')
    expect(platform.exitCode).toBeNull()
  })

  it('reports the crash in the status until the reloaded renderer is ready again (CR-03)', async () => {
    const { platform, host, renderer } = await boot()
    renderer.ready()
    expect(host.lastStatus()).toMatchObject({ rendererError: null })
    platform.window.rendererGone('crashed')
    await until(() => (host.lastStatus() as CompanionStatus).rendererError !== null, 2000, 'renderer error status')
    expect(host.lastStatus()).toMatchObject({ rendererError: { code: 'promptx/companion/renderer-gone', detail: 'crashed' } })
    renderer.ready()
    await until(() => (host.lastStatus() as CompanionStatus).rendererError === null, 2000, 'recovered status')
    expect(platform.exitCode).toBeNull()
  })

  it('exits 3 when the window stays unresponsive', async () => {
    const { platform } = await boot()
    platform.window.emit('unresponsive')
    await expect(platform.exited).resolves.toBe(3)
  })

  it('keeps running when the window becomes responsive again in time', async () => {
    const { platform } = await boot()
    platform.window.emit('unresponsive')
    await sleep(30)
    platform.window.emit('responsive')
    await sleep(100)
    expect(platform.exitCode).toBeNull()
  })
})

describe('global shortcut coordination (TC-02, D22)', () => {
  it('does not register a combination another live PromptX holds, and takes it over once that one is gone', async () => {
    const started = start()
    const harness = { ...started, host: await connect(started) }
    const lock = shortcutLockPath(harness.paths.locksDir, 'Control+P')
    mkdirSync(harness.paths.locksDir, { recursive: true })
    writeFileSync(lock, JSON.stringify({ pid: 777, profile: 'work' }))
    harness.platform.alive.add(777)
    harness.platform.ready()
    await until(() => statuses(harness.host).some(status => status.shortcut?.error?.code === 'promptx/shortcut/held-by-profile'), 2000, 'held')
    expect(harness.host.lastStatus()).toMatchObject({
      shortcut: { accelerator: 'Control+P', registered: false, error: { code: 'promptx/shortcut/held-by-profile', detail: 'work' } },
    })
    expect(harness.platform.shortcuts.registered.size).toBe(0)
    await until(() => harness.platform.tray?.last?.icon === 'warn', 2000, 'warn icon')
    expect(harness.platform.tray?.statusLine()).toBe('⚠ Global shortcut not active: used by PromptX in profile work · Runtime 44.10.2')

    harness.platform.alive.delete(777)
    await until(() => (harness.host.lastStatus() as CompanionStatus).shortcut?.registered === true, 2000, 'takeover')
    expect(JSON.parse(readFileSync(lock, 'utf8'))).toMatchObject({ pid: 4242 })
  })

  it('keeps refreshing the mtime of the lock it holds (heartbeat, F2)', async () => {
    const { paths } = await boot()
    const lock = shortcutLockPath(paths.locksDir, 'Control+P')
    const old = new Date(Date.now() - 2 * 60_000)
    utimesSync(lock, old, old)
    await until(() => Date.now() - statSync(lock).mtimeMs < 60_000, 2000, 'refreshed lock')
    expect(JSON.parse(readFileSync(lock, 'utf8'))).toMatchObject({ pid: 4242 })
  })

  it('gives the shortcut up when another live PromptX took its lock over, and takes it back once that one is gone (F2)', async () => {
    const { platform, host, paths } = await boot()
    const lock = shortcutLockPath(paths.locksDir, 'Control+P')
    await until(() => (host.lastStatus() as CompanionStatus).shortcut?.registered === true, 2000, 'registered')
    // 另一个 profile 把这边当成了已退出（例如 pid 复用的误判），接管了锁，而且还活着。
    platform.alive.add(777)
    writeFileSync(lock, JSON.stringify({ pid: 777, profile: 'work' }))
    await until(() => (host.lastStatus() as CompanionStatus).shortcut?.registered === false, 2000, 'lost')
    expect(host.lastStatus()).toMatchObject({
      shortcut: { accelerator: 'Control+P', registered: false, error: { code: 'promptx/shortcut/held-by-profile', detail: 'work' } },
    })
    expect(platform.shortcuts.registered.size).toBe(0)
    expect(JSON.parse(readFileSync(lock, 'utf8'))).toMatchObject({ pid: 777, profile: 'work' })
    platform.alive.delete(777)
    await until(() => (host.lastStatus() as CompanionStatus).shortcut?.registered === true, 2000, 'taken back')
    expect([...platform.shortcuts.registered.keys()]).toEqual(['Control+P'])
    expect(JSON.parse(readFileSync(lock, 'utf8'))).toMatchObject({ pid: 4242 })
  })

  it('warns about a macOS system shortcut but keeps the registration', async () => {
    const empty = '<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0">\n<dict/>\n</plist>\n'
    const { host, platform } = await boot({
      platform: { readSystemHotkeys: () => Promise.resolve(empty) },
      config: { globalShortcut: 'Command+Space' },
    })
    await until(() => (host.lastStatus() as CompanionStatus).shortcut?.warning !== undefined, 2000, 'warning')
    expect(host.lastStatus()).toEqual({
      shortcut: {
        accelerator: 'Command+Space',
        registered: true,
        warning: { code: 'promptx/shortcut/system-conflict', detail: 'Show Spotlight search' },
      },
      tray: true,
      visible: false,
      locale: 'en',
      rendererError: null,
    })
    expect(platform.shortcuts.registered.has('Command+Space')).toBe(true)
  })
})

describe('smoke mode', () => {
  it('after the renderer is ready shows the window, checks that close only hides, and reports', async () => {
    const { platform, host, renderer } = await boot({ mode: 'smoke' })
    renderer.ready()
    await until(() => host.of('smoke.report').length === 1, 3000, 'smoke report')
    expect(host.of('smoke.report')[0]).toEqual({
      windowCreated: true,
      windowShown: true,
      rendererReady: true,
      editorMounted: true,
      draftLoaded: true,
      shortcut: { accelerator: 'Control+P', registered: true },
      tray: true,
      noSandbox: false,
      closeHides: true,
    })
    expect(platform.window.destroyed).toBe(false)
    expect(platform.exitCode).toBeNull()
  })

  it('reports --no-sandbox and a failed draft load as they are', async () => {
    const { host, renderer } = await boot({
      mode: 'smoke',
      platform: { argv: ['/opt/electron/electron', '/lib/app', '--promptx-companion=abc', '--no-sandbox'] },
    })
    renderer.ready(false)
    await until(() => host.of('smoke.report').length === 1, 3000, 'smoke report')
    expect(host.of('smoke.report')[0]).toMatchObject({ noSandbox: true, draftLoaded: false, rendererReady: true })
  })

  it('still reports when the renderer never becomes ready', async () => {
    const { host } = await boot({ mode: 'smoke' })
    await until(() => host.of('smoke.report').length === 1, 3000, 'smoke report')
    expect(host.of('smoke.report')[0]).toMatchObject({
      windowCreated: true,
      windowShown: false,
      rendererReady: false,
      editorMounted: false,
      draftLoaded: false,
      closeHides: false,
    })
  })

  it('does nothing of the sort in normal mode', async () => {
    const { host, renderer, platform } = await boot()
    renderer.ready()
    await sleep(350)
    expect(host.of('smoke.report')).toEqual([])
    expect(platform.window.visible).toBe(false)
  })
})

describe('e2e mode (testing-plan 5, D17)', () => {
  it('refuses e2e.run unless the launch arguments said e2e', async () => {
    const { host } = await boot()
    await expect(host.peer.request('e2e.run', { action: 'state' })).rejects.toMatchObject({
      rpcCode: RPC_ERROR.business,
      info: { code: 'promptx/internal', detail: 'e2e disabled' },
    })
  })

  it('runs the core path: show, copy and hide through the renderer, verify and restore the clipboard', async () => {
    const { platform, host, renderer } = await boot({ mode: 'e2e' })
    renderer.ready()
    const text = '# 写作助手\n\n## 要求\n\n- 第一项\n    - 缩进的子项\n'
    const result = await host.peer.request('e2e.run', { action: 'core-path', text })
    expect(result).toMatchObject({
      ok: true,
      data: {
        focused: true,
        rendererAck: true,
        hidden: true,
        clipboardMatches: true,
        clipboardBeforeHide: true,
        renderer: { copied: true },
      },
    })
    expect(typeof result.data.showMs).toBe('number')
    expect(typeof result.data.copyToHiddenMs).toBe('number')
    expect(platform.window.visible).toBe(false)
    expect(platform.clipboard.text).toBe('previous clipboard')
    expect(platform.clipboard.writes).toEqual([text, 'previous clipboard'])
  })

  it('reports state and save results from the renderer', async () => {
    const { host, renderer } = await boot({ mode: 'e2e' })
    renderer.ready()
    const state: E2eResult = await host.peer.request('e2e.run', { action: 'state' })
    expect(state).toMatchObject({ ok: true, data: { mode: 'e2e', booted: true, rendererReady: true, tray: true, renderer: { textLength: 0 } } })
    const saved: E2eResult = await host.peer.request('e2e.run', { action: 'save-to-library' })
    expect(saved).toMatchObject({ ok: true, data: { outcome: 'saved', relPath: 'e2e.md' } })
    expect(typeof saved.data.ms).toBe('number')
  })
})

describe('e2e library read', () => {
  it('times reading one entry', async () => {
    const { host, root } = await boot({ mode: 'e2e' })
    writeEntry(root)
    const read: E2eResult = await host.peer.request('e2e.run', { action: 'host-read', relPath: 'a.md' })
    expect(read).toEqual({ ok: true, data: { ms: expect.any(Number) as number } })
  })
})

describe('logs (N-02)', () => {
  it('never contain the text that went through the companion', async () => {
    const { platform, host, renderer, logger, root } = await boot({ mode: 'e2e' })
    const named = await FakeHost.connect(root, SENTINEL)
    hosts.push(named)
    renderer.ready()
    await renderer.call('draft.load', {})
    await renderer.call('library.save', { text: SENTINEL, binding: null, folder: null, mode: 'normal', requestId: 'r1' })
    await host.peer.request('settings.update', { patch: { optimizeInstruction: SENTINEL } })
    // drafts 的位置是一个文件：写不进去。
    writeFileSync(join(root, 'drafts'), '')
    await renderer.call('draft.save', { text: SENTINEL, selection: null, binding: null })
    await renderer.invoke(IPC_CHANNELS.windowCopyText, SENTINEL)
    await host.peer.request('e2e.run', { action: 'core-path', text: SENTINEL })
    platform.clipboard.failWrite = true
    await renderer.invoke(IPC_CHANNELS.windowCopyAndHide, SENTINEL)
    expect(logger.entries.length).toBeGreaterThan(5)
    expect(logger.dump()).not.toContain('PROMPTX_SENTINEL')
    expect(logger.find('call.failed')?.fields).toMatchObject({ method: 'draft.save', code: 'promptx/draft/write-failed' })
  })
})
