import type { AppConfig } from '../../src/shared/types.ts'
import { DEFAULT_TOOLBAR_SHORTCUTS } from '../../src/shared/window-shortcuts.ts'

/** 测试里用的一份完整的小程序配置。 */
export const DEFAULT_APP_CONFIG: AppConfig = {
  ...DEFAULT_TOOLBAR_SHORTCUTS,
  libraryDir: '',
  confirmDelete: true,
  convertMiddleDot: true,
  convertYen: true,
  optimizeInstruction: '',
  globalShortcut: 'Control+P',
  hideOnBlur: false,
}
