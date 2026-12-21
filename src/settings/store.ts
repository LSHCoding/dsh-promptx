// 小程序的设置文件 `<root>/settings.json`：`{ version: 1, config, dsh }`（V0.1.10 design-spec 4.5）。
// 只有小程序写它；Host 只在首次导入时创建它（companion/legacy-import.ts），没连上小程序时读它给配置页显示。
//
// 读：文件不存在用默认值；某个字段坏了只把那个字段换成默认值；整个文件读不出来、不是 JSON 或版本不认识时全用默认值，
// 并在下一次写入之前把原文件改名成 settings.json.bad，不直接覆盖。
// 写是同步的：文件很小，也省掉了串行和退出前等写入完成这两件事。

import { readFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { errnoCode } from '../local/process-utils.ts'
import { writePrivateFileSync } from '../local/private-file.ts'
import { parseAccelerator } from '../shared/accelerator.ts'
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

/** missing：文件不存在；broken：文件在，但整个用不了。 */
export function readSettings(root: string): { state: 'ok'; settings: StoredSettings } | { state: 'missing' | 'broken' } {
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(settingsPath(root), 'utf8'))
  } catch (error) {
    return { state: errnoCode(error) === 'ENOENT' ? 'missing' : 'broken' }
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
  /** 磁盘上的文件用不了：写之前先挪开它。 */
  #broken = false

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
  load(): 'ok' | 'missing' | 'broken' {
    const result = readSettings(this.#root)
    if (result.state === 'ok') this.#settings = result.settings
    this.#broken = result.state === 'broken'
    return result.state
  }

  /** 写入已校验的改动。写不进去时抛错，内存里的值也不变。 */
  update(patch: Partial<AppConfig>): void {
    const next = { ...this.#settings, config: { ...this.#settings.config, ...patch } }
    this.#write(next)
    this.#settings = next
  }

  /** 记下 dsh 的状态。写不进去时抛错，但这次运行照样用新的值。 */
  setDsh(dsh: HostState): void {
    if (JSON.stringify(dsh) === JSON.stringify(this.#settings.dsh)) return
    this.#settings = { ...this.#settings, dsh }
    this.#write(this.#settings)
  }

  #write(settings: StoredSettings): void {
    const file = settingsPath(this.#root)
    if (this.#broken) {
      try {
        renameSync(file, `${file}.bad`)
      } catch (error) {
        // 已经被用户删掉了：没有要保留的内容。
        if (errnoCode(error) !== 'ENOENT') throw error
      }
      this.#broken = false
    }
    writePrivateFileSync(file, serializeSettings(settings))
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
