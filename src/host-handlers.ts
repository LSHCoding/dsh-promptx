// 小程序 → Host 的请求和通知分发：要用 dsh 才能做的事（优化、生成标题标签、打开 dsh 的配置页），以及小程序上报的状态和设置。
// 小程序是本机进程，但仍按不可信输入对待：每个参数先做类型检查。

import { isRecord, record, str } from './data-handlers.ts'
import type { HostPeer, OptimizeApi } from './services.ts'
import { parseAppConfig } from './settings/store.ts'
import type { CompanionSettings, CompanionStatus, ErrorInfo, PromptMetadata } from './shared/types.ts'

export interface AgentHandlerDeps {
  optimize: OptimizeApi
  suggestMetadata: (text: string) => Promise<PromptMetadata | null>
  openSettings: () => { open: string | null; navigated: boolean }
  onStatus: (status: CompanionStatus) => void
  onSettings: (settings: CompanionSettings) => void
}

/** 给新建立的连接注册所有处理函数。 */
export function attachAgentHandlers(peer: HostPeer, deps: AgentHandlerDeps): void {
  peer.handle('library.suggestMetadata', async params => ({
    metadata: await deps.suggestMetadata(str(record(params).text, 'text')),
  }))
  peer.handle('optimize.start', async params => ({ session: await deps.optimize.start(str(record(params).text, 'text')) }))
  peer.handle('optimize.followup', async params => ({ session: await deps.optimize.followup(str(record(params).text, 'text')) }))
  peer.handle('optimize.retry', async params => ({ session: await deps.optimize.retry(str(record(params).roundId, 'roundId')) }))
  peer.handle('optimize.cancel', () => ({ session: deps.optimize.cancel() }))
  peer.handle('optimize.clear', () => {
    deps.optimize.clear()
    return {}
  })
  peer.handle('optimize.state', () => ({ session: deps.optimize.state() }))

  peer.handle('host.openSettings', () => deps.openSettings())

  peer.on('status', (status) => {
    // 字段不合格的整条忽略：Host 拿 locale 选优化指令的语言、拿 rendererError 给配置页显示，不能用半截数据。
    const parsed = companionStatus(status)
    if (parsed !== null) deps.onStatus(parsed)
  })
  peer.on('settings', (settings) => {
    if (!isRecord(settings) || typeof settings.effectiveLibraryDir !== 'string') return
    deps.onSettings({ config: parseAppConfig(settings.config), effectiveLibraryDir: settings.effectiveLibraryDir })
  })
}

function errorInfo(value: unknown): ErrorInfo | null | undefined {
  if (value === null) return null
  if (!isRecord(value) || typeof value.code !== 'string') return undefined
  if (value.detail !== undefined && typeof value.detail !== 'string') return undefined
  return value.detail === undefined ? { code: value.code } : { code: value.code, detail: value.detail.slice(0, 300) }
}

/** status 通知的检查。shortcut 原样交给配置页（页面自己会再检查）；其余字段都要合格，否则返回 null。 */
export function companionStatus(value: unknown): CompanionStatus | null {
  if (!isRecord(value)) return null
  const { shortcut, tray, visible, locale } = value
  if (shortcut !== null && !isRecord(shortcut)) return null
  if (typeof tray !== 'boolean' || typeof visible !== 'boolean') return null
  if (locale !== 'zh' && locale !== 'en') return null
  const rendererError = errorInfo(value.rendererError)
  if (rendererError === undefined) return null
  return { shortcut: shortcut as CompanionStatus['shortcut'], tray, visible, locale, rendererError }
}
