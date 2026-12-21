// 小程序的启动参数和由它推出的文件位置（V0.1.10 design-spec 4.1）：
//   <Electron> <安装副本目录> --promptx-companion=<root> --promptx-mode=normal|smoke|e2e --promptx-launch=host|launcher|autostart [--no-sandbox]
// Chromium 会往 argv 里追加自己的参数，这里只认 --promptx- 开头的三个。

import { isAbsolute, join, resolve } from 'node:path'
import {
  COMPANION_LAUNCH_ARG,
  COMPANION_MARKER_ARG,
  COMPANION_MODE_ARG,
  type CompanionLaunch,
  type CompanionMode,
} from '../../shared/protocol.ts'

export interface CompanionArgs {
  /** `<dsh 数据目录>/promptx` */
  root: string
  mode: CompanionMode
  launch: CompanionLaunch
}

export type CompanionArgsResult = { ok: true; args: CompanionArgs } | { ok: false; problem: string }

const MODES: readonly CompanionMode[] = ['normal', 'smoke', 'e2e']
const LAUNCHES: readonly CompanionLaunch[] = ['host', 'launcher', 'autostart']

/** 数据目录缺失或不是绝对路径时返回 problem，入口据此以退出码 2 退出，不在未知位置写文件。 */
export function parseCompanionArgs(argv: readonly string[]): CompanionArgsResult {
  const root = valueOf(argv, COMPANION_MARKER_ARG)
  if (root === undefined || !isAbsolute(root)) return { ok: false, problem: `${COMPANION_MARKER_ARG} is missing or not an absolute path` }
  const mode = valueOf(argv, COMPANION_MODE_ARG)
  const launch = valueOf(argv, COMPANION_LAUNCH_ARG)
  return {
    ok: true,
    args: {
      root: resolve(root),
      mode: MODES.find(item => item === mode) ?? 'normal',
      launch: LAUNCHES.find(item => item === launch) ?? 'host',
    },
  }
}

function valueOf(argv: readonly string[], name: string): string | undefined {
  return argv.find(arg => arg.startsWith(`${name}=`))?.slice(name.length + 1)
}

export interface CompanionPaths {
  /** 小窗偏好。 */
  prefs: string
  /** 小程序日志目录。 */
  logDir: string
  /** 全局快捷键锁、回收站记录锁、单实例锁所在的目录。 */
  locksDir: string
  /** 单实例锁。 */
  appLock: string
  /** Electron 用户数据目录；Electron 自己的单实例锁也按它区分。 */
  userData: string
}

export function companionPaths(root: string): CompanionPaths {
  const locksDir = join(root, 'locks')
  return {
    prefs: join(root, 'prefs.json'),
    logDir: join(root, 'logs'),
    locksDir,
    appLock: join(locksDir, 'app.lock'),
    userData: join(root, 'electron', 'app'),
  }
}
