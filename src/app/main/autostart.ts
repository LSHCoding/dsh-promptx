// 开机自启（V0.1.10 design-spec 7），只有 macOS：LaunchAgent 登录时运行启动入口里的脚本。
// plist 只指向那个脚本，升级时 Host 改写脚本就行，不用改 plist。开关的状态就是 plist 文件存不存在，不另存一份。
// 写入和删除都不调用 launchctl：打开后下次登录生效，关闭后也不影响正在运行的小程序。

import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

import { assertPrintable, launcherScriptPath, plistDocument, rootHash, xmlEscape } from '../../local/launcher-entry.ts'
import { PromptxError } from '../../shared/errors.ts'

export interface AutostartOptions {
  /** `<dsh 数据目录>/promptx` */
  root: string
  /** 用户主目录，测试时替换。 */
  home?: string
}

export function launchAgentPath(options: AutostartOptions): string {
  return join(options.home ?? homedir(), 'Library', 'LaunchAgents', `dsh-promptx.${rootHash(options.root)}.plist`)
}

export function isAutostartEnabled(options: AutostartOptions): boolean {
  return existsSync(launchAgentPath(options))
}

/** 打开或关闭开机自启。启动入口不在时打不开：登录时没有东西可以运行。 */
export function setAutostart(enabled: boolean, options: AutostartOptions): void {
  const file = launchAgentPath(options)
  if (!enabled) {
    rmSync(file, { force: true })
    return
  }
  const script = launcherScriptPath(options.root, options.home)
  if (!existsSync(script)) throw new PromptxError('promptx/settings/unavailable', 'the launcher entry is missing')
  assertPrintable([script])
  mkdirSync(dirname(file), { recursive: true })
  const temp = `${file}.${process.pid}.tmp`
  writeFileSync(temp, plistDocument([
    `  <key>Label</key>\n  <string>dsh-promptx.${rootHash(options.root)}</string>`,
    `  <key>ProgramArguments</key>\n  <array>\n    <string>${xmlEscape(script)}</string>\n    <string>autostart</string>\n  </array>`,
    '  <key>RunAtLoad</key>\n  <true/>',
    '  <key>ProcessType</key>\n  <string>Interactive</string>',
  ]), { mode: 0o600 })
  renameSync(temp, file)
}
