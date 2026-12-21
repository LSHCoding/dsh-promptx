// 小程序的设置文件 `<root>/settings.json`：`{ version: 1, config, dsh }`（V0.1.10 design-spec 4.5）。
// 只有小程序写它；Host 只在首次导入时创建它（companion/legacy-import.ts），没连上小程序时读它给配置页显示。
//
// 读：文件不存在用默认值；某个字段坏了只把那个字段换成默认值；整个文件不是 JSON 或版本不认识时全用默认值，
// 等用户真的改了设置才替换它，替换之前先改名留底（settings.json.bad），不直接覆盖。
// 文件读不出来（权限、磁盘错误）时里面的内容可能是好的：这次运行用默认值，但不写它，也不挪它。
// 写是同步的：文件很小，也省掉了串行和退出前等写入完成这两件事。

import { existsSync, readFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { errnoCode } from '../local/process-utils.ts'
import { writePrivateFileSync } from '../local/private-file.ts'
import { parseAccelerator } from '../shared/accelerator.ts'
import { PromptxError } from '../shared/errors.ts'
import type { AppConfig, HostState } from '../shared/types.ts'
import { DEFAULT_TOOLBAR_SHORTCUTS, readToolbarShortcuts } from '../shared/window-shortcuts.ts'
import { DEFAULT_SHORTCUT } from './location.ts'

export interface StoredSettings {
  config: AppConfig
  /** 最近一次 host.state：dsh 没开时语言、明暗和技能目录沿用它。 */
  dsh: HostState
}

/** 和 dsh 的 Config 声明（config.ts）里的默认值相同，测试核对两边一致。 */
export const DEFAULT_APP_CONFIG: AppConfig = {
  libraryDir: '',
  confirmDelete: true,
  convertMiddleDot: true,
  convertYen: true,
  optimizeInstruction: '',
  globalShortcut: DEFAULT_SHORTCUT,
  ...DEFAULT_TOOLBAR_SHORTCUTS,
  hideOnBlur: false,
}

const DEFAULT_HOST_STATE: HostState = { locale: null, theme: 'system', skillDirs: [], agentsHome: null }

export function settingsPath(root: string): string {
  return join(root, 'settings.json')
}

export function serializeSettings(settings: StoredSettings): string {
  return `${JSON.stringify({ version: 1, config: settings.config, dsh: settings.dsh }, null, 2)}\n`
}

/** 文件的状态。missing：不存在；broken：内容整个用不了；unreadable：在，但这次读不出来。 */
export type SettingsFileState = 'ok' | 'missing' | 'broken' | 'unreadable'

export function readSettings(root: string): { state: 'ok'; settings: StoredSettings } | { state: Exclude<SettingsFileState, 'ok'> } {
  let text: string
  try {
    text = readFileSync(settingsPath(root), 'utf8')
  } catch (error) {
    return { state: errnoCode(error) === 'ENOENT' ? 'missing' : 'unreadable' }
  }
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return { state: 'broken' }
  }
  if (!isRecord(raw) || raw.version !== 1) return { state: 'broken' }
  return { state: 'ok', settings: { config: parseAppConfig(raw.config), dsh: parseHostState(raw.dsh) } }
}

/** 逐个字段检查，坏了的换成默认值。路径和全局快捷键的写法不在这里挑错：由用到它们的地方报原因。 */
export function parseAppConfig(raw: unknown): AppConfig {
  const source = isRecord(raw) ? raw : {}
  const typed = Object.fromEntries(Object.entries(DEFAULT_APP_CONFIG).map(([field, fallback]) => (
    [field, typeof source[field] === typeof fallback ? source[field] : fallback]
  ))) as unknown as AppConfig
  return {
    ...typed,
    // 工具栏快捷键直接交给界面匹配按键，写法必须规范。空串表示不设。
    ...readToolbarShortcuts((field) => {
      if (typed[field].trim() === '') return ''
      const parsed = parseAccelerator(typed[field], 'window')
      return parsed.ok ? parsed.canonical : DEFAULT_APP_CONFIG[field]
    }),
  }
}

function parseHostState(raw: unknown): HostState {
  const { locale, theme, skillDirs, agentsHome } = isRecord(raw) ? raw : {}
  return {
    locale: locale === 'zh' || locale === 'en' ? locale : DEFAULT_HOST_STATE.locale,
    theme: theme === 'light' || theme === 'dark' ? theme : DEFAULT_HOST_STATE.theme,
    skillDirs: Array.isArray(skillDirs) ? skillDirs.filter(dir => typeof dir === 'string') : [],
    agentsHome: typeof agentsHome === 'string' ? agentsHome : null,
  }
}

export class SettingsStore {
  readonly #root: string
  #settings: StoredSettings = { config: DEFAULT_APP_CONFIG, dsh: DEFAULT_HOST_STATE }
  #file: SettingsFileState = 'missing'

  constructor(root: string) {
    this.#root = root
  }

  get config(): AppConfig {
    return this.#settings.config
  }

  get dsh(): HostState {
    return this.#settings.dsh
  }

  /** 启动时同步读入一次。返回文件的状态，调用方记日志。 */
  load(): SettingsFileState {
    const result = readSettings(this.#root)
    if (result.state === 'ok') this.#settings = result.settings
    this.#file = result.state
    return result.state
  }

  /** 写入已校验的改动。写不进去时抛错，内存里的值也不变。 */
  update(patch: Partial<AppConfig>): void {
    const next = { ...this.#settings, config: { ...this.#settings.config, ...patch } }
    this.#write(next)
    this.#settings = next
  }

  /**
   * 记下 dsh 的状态。写不进去时抛错，但这次运行照样用新的值。
   * 磁盘上的文件用不了时只记在内存里：这不是用户改了设置，不能因为 dsh 连上就用默认值替换掉它。
   */
  setDsh(dsh: HostState): void {
    if (JSON.stringify(dsh) === JSON.stringify(this.#settings.dsh)) return
    this.#settings = { ...this.#settings, dsh }
    if (this.#file === 'broken' || this.#file === 'unreadable') return
    this.#write(this.#settings)
  }

  #write(settings: StoredSettings): void {
    const file = settingsPath(this.#root)
    if (this.#file === 'unreadable') throw new PromptxError('promptx/settings/unavailable', 'settings.json cannot be read')
    if (this.#file === 'broken') {
      // 已有的留底也是用户的内容，换个没用过的名字。
      let backup = `${file}.bad`
      for (let n = 2; existsSync(backup); n++) backup = `${file}.bad-${n}`
      try {
        renameSync(file, backup)
      } catch (error) {
        // 已经被用户删掉了：没有要保留的内容。
        if (errnoCode(error) !== 'ENOENT') throw error
      }
    }
    writePrivateFileSync(file, serializeSettings(settings))
    this.#file = 'ok'
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
