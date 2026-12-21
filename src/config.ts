// PromptX 的 Config。字段全部 volatile：修改时插件不重启，值原地更新（design-spec 4.2）。
// 配置写在 profile 的 cordis.patch.yml 里 `id: promptx` 这一行，由 dsh 的 settings.update() 写入。
// V0.1.10 起只有 runtimeSource 还在用；其余字段由小程序保存在 settings.json（settings/store.ts），
// 这里的声明留着，是因为首次导入要读旧 profile 里已有的值。

import Schema from '@deepseek-ai/schemastery'
import type { Volatile } from '@deepseek-ai/cordis'
import { DEFAULT_SHORTCUT } from './settings/location.ts'
import type { PromptxConfig, RuntimeSource } from './shared/types.ts'
import { DEFAULT_TOOLBAR_SHORTCUTS, readToolbarShortcuts, type ToolbarShortcutField } from './shared/window-shortcuts.ts'

export const RUNTIME_SOURCES: readonly RuntimeSource[] = ['auto', 'mirror', 'official']

/** dsh 传给 apply 的配置：每个字段都是可原地更新的引用。 */
export interface ConfigRefs extends Record<ToolbarShortcutField, Volatile<string>> {
  libraryDir: Volatile<string>
  confirmDelete: Volatile<boolean>
  convertMiddleDot: Volatile<boolean>
  convertYen: Volatile<boolean>
  optimizeInstruction: Volatile<string>
  globalShortcut: Volatile<string>
  hideOnBlur: Volatile<boolean>
  runtimeSource: Volatile<RuntimeSource>
}

export const Config: Schema<unknown, ConfigRefs> = Schema.object({
  libraryDir: Schema.string().default('').volatile()
    .description('Prompt library directory. Empty means <dsh home>/promptx/library. Absolute path or starting with ~.'),
  confirmDelete: Schema.boolean().default(true).volatile()
    .description('Ask before moving a prompt to the trash.'),
  convertMiddleDot: Schema.boolean().default(true).volatile()
    .description('Convert repeated middle dots to backticks or a code block.'),
  convertYen: Schema.boolean().default(true).volatile()
    .description('Convert repeated yen signs to dollar signs or a display math block.'),
  optimizeInstruction: Schema.string().role('textarea').default('').volatile()
    .description('Instruction sent to the model when optimizing. Empty means the built-in default.'),
  globalShortcut: Schema.string().default(DEFAULT_SHORTCUT).volatile()
    .description('Global shortcut (Electron accelerator) that shows or hides the PromptX window. Empty disables it.'),
  shortcutLibrary: Schema.string().default(DEFAULT_TOOLBAR_SHORTCUTS.shortcutLibrary).volatile().description('Shortcut for toggling the library.'),
  shortcutSave: Schema.string().default(DEFAULT_TOOLBAR_SHORTCUTS.shortcutSave).volatile().description('Shortcut for saving a new Prompt.'),
  shortcutOptimize: Schema.string().default(DEFAULT_TOOLBAR_SHORTCUTS.shortcutOptimize).volatile().description('Shortcut for rewriting or stopping a rewrite.'),
  shortcutClear: Schema.string().default(DEFAULT_TOOLBAR_SHORTCUTS.shortcutClear).volatile().description('Shortcut for clearing the editor.'),
  shortcutChat: Schema.string().default(DEFAULT_TOOLBAR_SHORTCUTS.shortcutChat).volatile().description('Shortcut for toggling the chat pane.'),
  shortcutSettings: Schema.string().default(DEFAULT_TOOLBAR_SHORTCUTS.shortcutSettings).volatile().description('Shortcut for opening PromptX settings.'),
  shortcutClose: Schema.string().default(DEFAULT_TOOLBAR_SHORTCUTS.shortcutClose).volatile().description('Shortcut for hiding the PromptX window.'),
  hideOnBlur: Schema.boolean().default(false).volatile()
    .description('Legacy setting kept for existing profiles. PromptX now stays visible when it loses focus.'),
  runtimeSource: Schema.union(['auto', 'mirror', 'official'] as const).default('auto').volatile()
    .description('Where to download the Electron runtime: auto (mirror first, then official), mirror only, or official only.'),
}) as unknown as Schema<unknown, ConfigRefs>

/** 读出当前值。 */
export function readConfig(refs: ConfigRefs): PromptxConfig {
  return {
    libraryDir: refs.libraryDir.get(),
    confirmDelete: refs.confirmDelete.get(),
    convertMiddleDot: refs.convertMiddleDot.get(),
    convertYen: refs.convertYen.get(),
    optimizeInstruction: refs.optimizeInstruction.get(),
    globalShortcut: refs.globalShortcut.get(),
    ...readToolbarShortcuts(field => refs[field].get()),
    hideOnBlur: refs.hideOnBlur.get(),
    runtimeSource: refs.runtimeSource.get(),
  }
}
