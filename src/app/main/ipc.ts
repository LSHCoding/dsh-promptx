// 主进程的 IPC 处理（design-spec 5.3 末段、9「渲染进程越权调用」）。
//
// - 每个处理函数先核对 event.sender 就是小窗自己的 webContents，其他来源一律拒绝；
// - call 只接受 RENDERER_FORWARDED_METHODS 里的方法；
// - 参数先做类型检查再交给处理函数，处理请求的那一端（data-handlers.ts、host-handlers.ts）还会再校验一遍。
// 预加载脚本那边也有一份同样的白名单，这里不依赖它：渲染进程被攻破时预加载的检查可以被绕过，主进程这一层不能。

import type { BridgeResult, EntryMetadataFields, Prefs, ResolvedConfig, WindowBounds } from '../../shared/bridge.ts'
import { RENDERER_FORWARDED_METHODS, type RendererForwardedMethod } from '../../shared/protocol.ts'
import { isSettingsSection, sanitizeSettingsPatch } from '../../shared/settings.ts'
import type { SettingsSection } from '../../shared/types.ts'
import { IPC_CHANNELS } from './channels.ts'
import type { EntryEditorManager } from './entry-editor.ts'
import type { SettingsWindowManager } from './settings-window.ts'

export interface IpcEventLike {
  sender: unknown
}

/** ipcMain 的子集。 */
export interface IpcMainLike {
  handle(channel: string, listener: (event: IpcEventLike, ...args: unknown[]) => unknown): void
  on(channel: string, listener: (event: IpcEventLike, ...args: unknown[]) => void): void
}

export interface ReadyInfo {
  editorMounted: boolean
  draftLoaded: boolean
}

export interface E2eRendererResult {
  ok: boolean
  data: Record<string, unknown>
}

export interface IpcHandlers {
  call(method: RendererForwardedMethod, params: Record<string, unknown>): Promise<BridgeResult<unknown>>
  getConfig(): ResolvedConfig | null
  hide(): void
  copyAndHide(text: string): Promise<BridgeResult<null>>
  copyText(text: string): Promise<BridgeResult<null>>
  getBounds(): WindowBounds
  setWidth(width: number, anchor: 'left' | 'right'): WindowBounds
  /** 打开设置窗口；section 不合法时按没传处理。 */
  openSettings(section: SettingsSection | undefined): BridgeResult<null>
  getPrefs(): Prefs
  ready(info: ReadyInfo): void
  flushed(id: number): void
  e2eDone(id: number, result: E2eRendererResult): void
  setMinWidth(width: number): void
  setPrefs(patch: Record<string, unknown>): void
}

export type IpcRejection = 'sender' | 'arguments'

export interface RegisterIpcOptions {
  /** 消息是否来自小窗自己的 webContents。 */
  isTrusted: (sender: unknown) => boolean
  handlers: IpcHandlers
  /** 被拒绝时调用（只传通道名和原因），用于记日志。 */
  onRejected?: (channel: string, why: IpcRejection) => void
}

const FORWARDED: ReadonlySet<string> = new Set(RENDERER_FORWARDED_METHODS)

export function isForwardedMethod(value: unknown): value is RendererForwardedMethod {
  return typeof value === 'string' && FORWARDED.has(value)
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto: unknown = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function isId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

const INVALID = { code: 'promptx/internal', detail: 'invalid arguments' } as const

/** 未受信任的来源调用 invoke 类通道时抛出的错误（渲染进程那边的 invoke 以失败结束）。 */
export class UntrustedSenderError extends Error {
  constructor(channel: string) {
    super(`untrusted sender on ${channel}`)
    this.name = 'UntrustedSenderError'
  }
}

export function registerIpcHandlers(ipc: IpcMainLike, options: RegisterIpcOptions): void {
  const { isTrusted, handlers } = options
  const rejected = options.onRejected ?? (() => {})

  /** invoke 类：来源不对时抛错，参数不对时由各通道自己决定返回什么。 */
  const handle = (channel: string, run: (args: unknown[]) => unknown): void => {
    ipc.handle(channel, (event, ...args) => {
      if (!isTrusted(event.sender)) {
        rejected(channel, 'sender')
        throw new UntrustedSenderError(channel)
      }
      return run(args)
    })
  }

  /** send 类：来源不对、参数不对都直接忽略。 */
  const listen = (channel: string, run: (args: unknown[]) => boolean): void => {
    ipc.on(channel, (event, ...args) => {
      if (!isTrusted(event.sender)) {
        rejected(channel, 'sender')
        return
      }
      if (!run(args)) rejected(channel, 'arguments')
    })
  }

  handle(IPC_CHANNELS.call, ([method, params]) => {
    if (!isForwardedMethod(method) || !(params === undefined || isPlainObject(params))) {
      rejected(IPC_CHANNELS.call, 'arguments')
      return Promise.resolve({ ok: false, error: INVALID })
    }
    return handlers.call(method, params ?? {})
  })

  handle(IPC_CHANNELS.getConfig, () => handlers.getConfig())

  handle(IPC_CHANNELS.windowHide, () => {
    handlers.hide()
  })

  handle(IPC_CHANNELS.windowCopyAndHide, ([text]) => {
    if (typeof text !== 'string') {
      rejected(IPC_CHANNELS.windowCopyAndHide, 'arguments')
      return Promise.resolve({ ok: false, error: { code: 'promptx/clipboard/write-failed', detail: 'invalid arguments' } })
    }
    return handlers.copyAndHide(text)
  })

  handle(IPC_CHANNELS.windowCopyText, ([text]) => {
    if (typeof text !== 'string') {
      rejected(IPC_CHANNELS.windowCopyText, 'arguments')
      return Promise.resolve({ ok: false, error: { code: 'promptx/clipboard/write-failed', detail: 'invalid arguments' } })
    }
    return handlers.copyText(text)
  })

  handle(IPC_CHANNELS.windowGetBounds, () => handlers.getBounds())

  handle(IPC_CHANNELS.windowSetWidth, ([width, anchor]) => {
    if (!isFiniteNumber(width) || width <= 0 || (anchor !== 'left' && anchor !== 'right')) {
      rejected(IPC_CHANNELS.windowSetWidth, 'arguments')
      throw new Error('invalid arguments')
    }
    return handlers.setWidth(width, anchor)
  })

  handle(IPC_CHANNELS.windowOpenSettings, ([section]) => handlers.openSettings(isSettingsSection(section) ? section : undefined))

  handle(IPC_CHANNELS.prefsGet, () => handlers.getPrefs())

  listen(IPC_CHANNELS.ready, ([info]) => {
    if (!isPlainObject(info)) return false
    handlers.ready({ editorMounted: info.editorMounted === true, draftLoaded: info.draftLoaded === true })
    return true
  })

  listen(IPC_CHANNELS.flushed, ([id]) => {
    if (!isId(id)) return false
    handlers.flushed(id)
    return true
  })

  listen(IPC_CHANNELS.e2eDone, ([id, result]) => {
    if (!isId(id) || !isPlainObject(result) || typeof result.ok !== 'boolean') return false
    handlers.e2eDone(id, { ok: result.ok, data: isPlainObject(result.data) ? result.data : {} })
    return true
  })

  listen(IPC_CHANNELS.windowSetMinWidth, ([width]) => {
    if (!isFiniteNumber(width) || width < 0) return false
    handlers.setMinWidth(width)
    return true
  })

  listen(IPC_CHANNELS.prefsSet, ([patch]) => {
    if (!isPlainObject(patch)) return false
    handlers.setPrefs(patch)
    return true
  })
}

/** 子窗口独立能力表；不扩大主窗口通用 call/prefs/window 通道的信任范围。 */
export function registerEntryEditorIpc(
  ipc: IpcMainLike, isMain: (sender: unknown) => boolean, getEditor: () => EntryEditorManager | null,
): void {
  const handle = (channel: string, main: boolean, run: (editor: EntryEditorManager, args: unknown[]) => unknown): void => {
    ipc.handle(channel, (event, ...args) => {
      const editor = getEditor()
      if (editor === null || !(main ? isMain(event.sender) : editor.isSender(event.sender))) throw new UntrustedSenderError(channel)
      return run(editor, args)
    })
  }
  handle(IPC_CHANNELS.entryEditorOpen, true, (editor, [relPath]) => {
    if (typeof relPath !== 'string' || relPath.length === 0 || relPath.length > 4096) return { ok: false, error: INVALID }
    return editor.open(relPath)
  })
  handle(IPC_CHANNELS.entryEditorGetState, false, editor => editor.getState())
  handle(IPC_CHANNELS.entryEditorSave, false, (editor, [generation]) => (
    editor.canAct(generation) ? editor.save() : { ok: false, error: INVALID }
  ))
  handle(IPC_CHANNELS.entryEditorReload, false, (editor, [generation]) => (
    editor.canAct(generation) ? editor.reload() : { ok: false, error: INVALID }
  ))
  handle(IPC_CHANNELS.entryEditorClose, false, (editor, [generation]) => (
    generation === undefined || editor.canAct(generation) ? editor.close() : { ok: false, error: INVALID }
  ))
  ipc.on(IPC_CHANNELS.entryEditorUpdate, (event, text, selection, generation, fields) => {
    const editor = getEditor()
    if (editor === null || !editor.isSender(event.sender) || !editor.acceptsGeneration(generation)) return
    if (typeof text !== 'string' || !isPlainObject(selection) ||
      !Number.isSafeInteger(selection.anchor) || !Number.isSafeInteger(selection.head)) return
    const metadata = entryMetadataFields(fields)
    if (metadata === null) return
    editor.update(text, { anchor: selection.anchor as number, head: selection.head as number }, metadata)
  })
  ipc.on(IPC_CHANNELS.entryEditorPrepared, (event, id, generation, text, selection, fields) => {
    const editor = getEditor()
    if (editor === null || !editor.isSender(event.sender) || !editor.acceptsGeneration(generation)) return
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || typeof text !== 'string' || !isPlainObject(selection) ||
      !Number.isSafeInteger(selection.anchor) || !Number.isSafeInteger(selection.head)) return
    const metadata = entryMetadataFields(fields)
    if (metadata === null) return
    editor.prepared(id, generation as number, text, { anchor: selection.anchor as number, head: selection.head as number }, metadata)
  })
}

/** 设置窗口的通道（V0.1.6）：只接受设置窗口自己的 webContents；补丁先查类型和字段，之后再完整校验。 */
export function registerSettingsIpc(ipc: IpcMainLike, getSettings: () => SettingsWindowManager | null): void {
  const trusted = (channel: string, sender: unknown): SettingsWindowManager => {
    const settings = getSettings()
    if (settings === null || !settings.isSender(sender)) throw new UntrustedSenderError(channel)
    return settings
  }
  const handle = (channel: string, run: (settings: SettingsWindowManager, args: unknown[]) => unknown): void => {
    ipc.handle(channel, (event, ...args) => run(trusted(channel, event.sender), args))
  }
  handle(IPC_CHANNELS.settingsGetState, settings => settings.getState())
  handle(IPC_CHANNELS.settingsUpdate, (settings, [patch]) => {
    const sanitized = sanitizeSettingsPatch(patch)
    return sanitized === null ? { ok: false, error: INVALID } : settings.update(sanitized)
  })
  handle(IPC_CHANNELS.settingsChooseLibraryDir, settings => settings.chooseLibraryDir())
  handle(IPC_CHANNELS.settingsOpenLibraryDir, settings => settings.openLibraryDir())
  handle(IPC_CHANNELS.settingsOpenInDsh, settings => settings.openInDsh())
  handle(IPC_CHANNELS.settingsSetAutostart, (settings, [enabled]) => (
    typeof enabled === 'boolean' ? settings.setAutostart(enabled) : { ok: false, error: INVALID }
  ))
  handle(IPC_CHANNELS.settingsClose, (settings) => {
    settings.close()
  })
  ipc.on(IPC_CHANNELS.settingsRecording, (event, active) => {
    const settings = getSettings()
    if (settings === null || !settings.isSender(event.sender) || typeof active !== 'boolean') return
    settings.setRecording(active)
  })
}

function entryMetadataFields(value: unknown): EntryMetadataFields | undefined | null {
  if (value === undefined) return undefined
  if (!isPlainObject(value) || typeof value.title !== 'string' || typeof value.tags !== 'string') return null
  if (value.folder !== undefined && typeof value.folder !== 'string') return null
  return { title: value.title, tags: value.tags, ...(value.folder === undefined ? {} : { folder: value.folder }) }
}
