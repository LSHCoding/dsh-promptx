import { describe, expect, it } from 'vitest'
import {
  resolveConfig,
  resolveLocale,
  resolveTheme,
  WINDOW_BACKGROUND,
} from '../../../src/app/main/appearance.ts'
import type { CompanionConfig } from '../../../src/shared/types.ts'
import { DEFAULT_TOOLBAR_SHORTCUTS } from '../../../src/shared/window-shortcuts.ts'
import { trapProcessErrors } from './helpers.ts'

trapProcessErrors()

const config: CompanionConfig = {
  globalShortcut: 'Control+P',
  windowShortcuts: DEFAULT_TOOLBAR_SHORTCUTS,
  hideOnBlur: false,
  confirmDelete: true,
  convertMiddleDot: true,
  convertYen: true,
  locale: null,
  theme: 'system',
  libraryDir: '/Users/me/.dsh/promptx/library',
  dsh: { id: 1, profile: 'web' },
}

describe('resolveLocale', () => {
  it('uses the dsh preference when there is one', () => {
    expect(resolveLocale('zh', ['en-US'])).toBe('zh')
    expect(resolveLocale('en', ['zh-Hans-CN'])).toBe('en')
  })

  it('follows the first system language when dsh has no preference', () => {
    expect(resolveLocale(null, ['zh-Hans-CN', 'en-US'])).toBe('zh')
    expect(resolveLocale(null, ['zh-TW'])).toBe('zh')
    expect(resolveLocale(null, ['ZH-hk'])).toBe('zh')
    expect(resolveLocale(null, ['en-US', 'zh-Hans-CN'])).toBe('en')
    expect(resolveLocale(null, ['fr-FR'])).toBe('en')
  })

  it('falls back to English without any system language', () => {
    expect(resolveLocale(null, [])).toBe('en')
    expect(resolveLocale(null, [''])).toBe('en')
  })
})

describe('resolveTheme', () => {
  it('keeps an explicit light or dark choice regardless of the system', () => {
    expect(resolveTheme('light', true)).toBe('light')
    expect(resolveTheme('dark', false)).toBe('dark')
  })

  it('follows the system for system', () => {
    expect(resolveTheme('system', true)).toBe('dark')
    expect(resolveTheme('system', false)).toBe('light')
  })
})

describe('resolveConfig', () => {
  it('keeps every field and adds the resolved locale and theme', () => {
    expect(resolveConfig(config, { languages: ['zh-CN'], dark: true })).toEqual({
      ...config,
      resolvedLocale: 'zh',
      resolvedTheme: 'dark',
    })
  })

  it('does not let the system override explicit preferences', () => {
    const resolved = resolveConfig({ ...config, locale: 'en', theme: 'light' }, { languages: ['zh-CN'], dark: true })
    expect(resolved.resolvedLocale).toBe('en')
    expect(resolved.resolvedTheme).toBe('light')
  })
})

describe('WINDOW_BACKGROUND', () => {
  it('matches the dsh base background tokens', () => {
    expect(WINDOW_BACKGROUND).toEqual({ light: '#ffffff', dark: '#151517' })
  })
})
