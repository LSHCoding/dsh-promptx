// 小窗的语言和明暗（需求 S-03，design-spec 4.7）。dsh 报来的 locale 为 null、theme 为 system
// 表示「跟随系统」；小程序和 dsh 在同一台电脑上，按小程序看到的系统设置解析成具体值再交给渲染进程。

import type { ResolvedConfig } from '../../shared/bridge.ts'
import type { CompanionConfig } from '../../shared/types.ts'

export type Locale = ResolvedConfig['resolvedLocale']
export type Theme = ResolvedConfig['resolvedTheme']

/** 有偏好就用偏好；没有时看系统首选语言，以 zh 开头（含 zh-Hant）为中文，其他都是英文。 */
export function resolveLocale(preference: CompanionConfig['locale'], systemLanguages: readonly string[]): Locale {
  if (preference !== null) return preference
  const first = systemLanguages[0]?.trim().toLowerCase() ?? ''
  return first.startsWith('zh') ? 'zh' : 'en'
}

export function resolveTheme(preference: CompanionConfig['theme'], systemDark: boolean): Theme {
  if (preference === 'system') return systemDark ? 'dark' : 'light'
  return preference
}

export interface SystemAppearance {
  /** app.getPreferredSystemLanguages() */
  languages: readonly string[]
  /** nativeTheme.shouldUseDarkColors */
  dark: boolean
}

export function resolveConfig(config: CompanionConfig, system: SystemAppearance): ResolvedConfig {
  return {
    ...config,
    resolvedLocale: resolveLocale(config.locale, system.languages),
    resolvedTheme: resolveTheme(config.theme, system.dark),
  }
}

/**
 * 窗口底色：dsh 主题 token 里 `--dsw-alias-bg-base` 的浅色和深色值（styles/dsh-theme.css）。
 * 窗口在界面第一次绘制前就用这个颜色，显示时不会先闪一下白底。
 */
export const WINDOW_BACKGROUND: Readonly<Record<Theme, string>> = {
  light: '#ffffff',
  dark: '#151517',
}
