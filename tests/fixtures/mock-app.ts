// connector.spec.ts 启动的模拟小程序：独立的 Node 进程（Node 自己去掉类型），用真实的启动参数、单实例锁和 HostServer，
// 只是没有 Electron 和界面。它的行为由 `<root>/mock.json` 决定，每一步往 `<root>/events.txt` 追加一行 `<pid> <事件>`。
//
//   version、build   认证回复里报的版本和构建号
//   mode             见下面的 MockMode
// 测试往 `<root>/quit` 写一个 bye 的原因，它就以这个原因退出（菜单栏的退出、重启）。

import { appendFileSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { companionPaths, parseCompanionArgs } from '../../src/app/main/args.ts'
import { HostServer } from '../../src/app/main/host-server.ts'
import { acquireAppLocks } from '../../src/app/main/instance-lock.ts'
import { NULL_LOGGER } from '../../src/app/main/logger.ts'
import type { ByeReason } from '../../src/shared/protocol.ts'
import { DEFAULT_APP_CONFIG } from './app-config.ts'

export type MockMode =
  | 'normal'
  /** Host 连上 50 ms 后以退出码 1 退出，不发 bye。 */
  | 'crash'
  /** 一启动就以退出码 3 退出。 */
  | 'exit-early'
  /** 一直不开端点。 */
  | 'no-server'
  /** Host 连上 50 ms 后卡死：事件循环不再运转，也不理会 SIGTERM。 */
  | 'hang'
  /** 收到 shutdown 不退出，也不理会 SIGTERM。 */
  | 'stubborn'

export interface MockScript {
  version: string
  build: string
  mode: MockMode
}

const parsed = parseCompanionArgs(process.argv)
if (!parsed.ok) {
  process.stderr.write(`${parsed.problem}\n`)
  process.exit(2)
}
const { root, launch } = parsed.args
const script = JSON.parse(readFileSync(join(root, 'mock.json'), 'utf8')) as MockScript

function log(event: string): void {
  try {
    appendFileSync(join(root, 'events.txt'), `${process.pid} ${event}\n`)
  } catch {
    // 测试已经删掉了目录。
    process.exit(0)
  }
}

log(`start ${launch}`)
if (script.mode === 'exit-early') process.exit(3)
if (script.mode === 'hang' || script.mode === 'stubborn') process.on('SIGTERM', () => {})
else process.on('SIGTERM', () => process.exit(0))

const locks = await acquireAppLocks({
  electronLock: () => true,
  path: companionPaths(root).appLock,
  onLost: () => process.exit(0),
  logger: NULL_LOGGER,
  waitMs: 300,
})
if (locks === null) {
  log('locked out')
  process.exit(0)
}

async function quit(bye: ByeReason): Promise<void> {
  log(`quit ${bye}`)
  await server.stop(bye)
  await locks?.release()
  process.exit(0)
}

const server = new HostServer({
  root,
  build: { version: script.version, build: script.build },
  appDir: join(root, 'app', 'mock'),
  electron: '44.0.0',
  logger: NULL_LOGGER,
  getSettings: () => ({ config: DEFAULT_APP_CONFIG, effectiveLibraryDir: join(root, 'library') }),
  handlers: {
    'shutdown': async ({ reason }) => {
      log(`shutdown ${reason}`)
      if (script.mode === 'stubborn') return new Promise(() => {})
      // 回复是在这个函数返回之后才写出去的。
      setTimeout(() => {
        quit(reason).catch(() => process.exit(1))
      }, 0)
      return {}
    },
    'library.hasTitle': ({ title }) => ({ exists: title === 'taken' }),
    'settings.update': () => ({ ok: true }),
    'e2e.run': () => ({ ok: true, data: {} }),
  },
  onDshChange: (dsh) => {
    log(`dsh ${dsh === null ? 'none' : `${dsh.id} ${dsh.profile}`}`)
    if (dsh === null) return
    if (script.mode === 'crash') setTimeout(() => process.exit(1), 50)
    if (script.mode === 'hang') {
      setTimeout(() => {
        for (;;) Math.random()
      }, 50)
    }
  },
  onHostState: () => {},
  onWindowCommand: ({ command }) => {
    log(`command ${command}`)
  },
  onOptimizeEvent: () => {},
})
if (script.mode !== 'no-server') {
  await server.start()
  server.broadcast('status', { shortcut: null, tray: true, visible: false, locale: 'en', rendererError: null })
}
// 让进程一直活着，直到测试请它退出；测试目录被删掉时自己退出，不留孤儿进程。
setInterval(() => {
  let reason: string
  try {
    readFileSync(join(root, 'mock.json'))
    reason = readFileSync(join(root, 'quit'), 'utf8')
    // 测试刚建好文件、还没写进内容：下一轮再读。
    if (reason === '') return
    rmSync(join(root, 'quit'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).path?.endsWith('mock.json') === true) process.exit(0)
    return
  }
  quit(reason as ByeReason).catch(() => process.exit(1))
}, 20)
