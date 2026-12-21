// tests/host/*.spec.ts 用的模拟小程序：独立的 Node 进程（Node 自己去掉类型），用真实的启动参数、单实例锁、HostServer 和
// 数据层（backend.ts），只是没有 Electron 和界面。测试把它包成假的 Electron 可执行文件放进运行时目录，由真实的 Host（src/index.ts）启动。
//
// 行为由 `<root>/mock-script.json` 决定（测试在启动插件前写好），见 Script：
//   typed           读回草稿后保存的文字（null 表示不保存）
//   flush           收到 shutdown 时先写回的草稿（null 表示不写）
//   locale          status 里报的界面语言
//   rendererError   status 里报的界面崩溃状态
//   suggest         dsh 连上后请它给这段文字起标题，结果记成 `suggest <JSON>`
//   optimize        dsh 连上后请它优化这段文字
//   sweep           不为 null 时，用它作为内容依次调用库、回收站、优化的各个请求（日志不含内容的检查）
//   openSettings    为 true 时发一次 host.openSettings，结果记成 `openSettings <JSON>`
// 每一步往 `<root>/mock-events.txt` 追加一行 `<pid> <事件>`，小程序自己的日志写进 `<root>/mock-log.txt`，测试据此核对。
// 测试往 `<root>/quit` 写一个 bye 的原因，它就以这个原因退出。

import { appendFileSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { companionPaths, parseCompanionArgs } from '../../src/app/main/args.ts'
import { Backend } from '../../src/app/main/backend.ts'
import { HostServer } from '../../src/app/main/host-server.ts'
import { acquireAppLocks } from '../../src/app/main/instance-lock.ts'
import { formatLogLine, type CompanionLogger, type LogFields } from '../../src/app/main/logger.ts'
import { readAppBuild } from '../../src/local/app-build.ts'
import { AGENT_METHODS, type AgentRequests, type ByeReason, type DataRequests } from '../../src/shared/protocol.ts'
import { RpcError } from '../../src/shared/rpc.ts'
import type { ErrorInfo } from '../../src/shared/types.ts'

export interface Script {
  typed: string | null
  flush: string | null
  locale: 'zh' | 'en'
  rendererError: ErrorInfo | null
  suggest: string | null
  optimize: string | null
  sweep: string | null
  openSettings: boolean
}

const parsed = parseCompanionArgs(process.argv)
if (!parsed.ok) {
  process.stderr.write(`${parsed.problem}\n`)
  process.exit(2)
}
const { root } = parsed.args
/** Electron 的第一个参数是安装副本目录。 */
const appDir = process.argv[2] ?? ''

function append(name: string, line: string): void {
  try {
    appendFileSync(join(root, name), line)
  } catch {
    // 测试已经删掉了目录。
    process.exit(0)
  }
}

function log(event: string): void {
  append('mock-events.txt', `${process.pid} ${event}\n`)
}

const script = JSON.parse(readFileSync(join(root, 'mock-script.json'), 'utf8')) as Script
const write = (level: 'INFO' | 'WARN' | 'ERROR') => (event: string, fields?: LogFields) => {
  append('mock-log.txt', formatLogLine(new Date(), process.pid, level, event, fields))
}
const logger: CompanionLogger = { info: write('INFO'), warn: write('WARN'), error: write('ERROR') }

log(`start ${parsed.args.mode}`)
process.on('SIGTERM', () => process.exit(0))

const locks = await acquireAppLocks({
  electronLock: () => true,
  path: companionPaths(root).appLock,
  onLost: () => process.exit(1),
  logger,
  waitMs: 300,
})
if (locks === null) {
  log('locked out')
  process.exit(0)
}

const build = readAppBuild(appDir)
const backend = new Backend({
  root,
  version: build.version,
  electronVersion: '44.0.0',
  locale: () => script.locale,
  logger,
  onSettings: (settings) => {
    server.broadcast('settings', settings)
  },
})
backend.load()

let greeted = false
const server: HostServer = new HostServer({
  root,
  build,
  appDir,
  electron: '44.0.0',
  logger,
  getSettings: () => backend.settings,
  handlers: {
    'shutdown': async ({ reason }) => {
      log(`shutdown ${reason}`)
      if (script.flush !== null) {
        await backend.request('draft.save', { text: script.flush, selection: null, binding: null })
        log('flush ok')
      }
      // 回复是在这个函数返回之后才写出去的。
      setTimeout(() => {
        quit(reason).catch(() => process.exit(1))
      }, 0)
      return {}
    },
    'library.hasTitle': async ({ title }) => ({ exists: await backend.hasTitle(title) }),
    'settings.update': params => backend.request('settings.update', params),
    'e2e.run': command => ({ ok: true, data: { action: command.action } }),
  },
  onDshChange: (dsh) => {
    log(`dsh ${dsh === null ? 'none' : `${dsh.id} ${dsh.profile}`}`)
    if (dsh === null || greeted) return
    greeted = true
    withDsh().catch(() => process.exit(1))
  },
  onHostState: (state) => {
    backend.setDsh(state)
    log(`host.state ${JSON.stringify(state)}`)
  },
  onWindowCommand: ({ command }) => {
    log(`command ${command}`)
  },
  onOptimizeEvent: (event) => {
    log(`optimize.event ${event.type}`)
  },
})

async function quit(bye: ByeReason): Promise<void> {
  log(`quit ${bye}`)
  await server.stop(bye)
  await locks?.release()
  process.exit(0)
}

type Methods = AgentRequests & DataRequests

async function step<M extends keyof Methods>(name: string, method: M, params: Methods[M]['params']): Promise<Methods[M]['result'] | null> {
  try {
    const agent = (AGENT_METHODS as readonly string[]).includes(method)
    const result = await (agent
      ? server.request(method as keyof AgentRequests, params as never)
      : backend.request(method as keyof DataRequests, params as never)) as Methods[M]['result']
    log(`step ${name} ok`)
    return result
  } catch (error) {
    log(`step ${name} error ${JSON.stringify(error instanceof RpcError ? error.info : String(error))}`)
    return null
  }
}

const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

/** dsh 连上之后要它做的事。 */
async function withDsh(): Promise<void> {
  if (script.openSettings) log(`openSettings ${JSON.stringify(await step('host.openSettings', 'host.openSettings', {}))}`)
  if (script.suggest !== null) {
    log(`suggest ${JSON.stringify((await step('library.suggestMetadata', 'library.suggestMetadata', { text: script.suggest }))?.metadata ?? null)}`)
  }
  if (script.optimize !== null) await step('optimize.start', 'optimize.start', { text: script.optimize })
  if (script.sweep !== null) await sweep(script.sweep)
}

async function sweep(secret: string): Promise<void> {
  await step('draft.save', 'draft.save', { text: `${secret} draft`, selection: null, binding: null })
  const saved = await step('library.save', 'library.save', { text: `# ${secret}\n\n${secret} body\n`, binding: null, folder: null, mode: 'normal', requestId: 'sweep-1' })
  const binding = saved?.kind === 'saved' ? saved.binding : null
  const relPath = binding?.relPath ?? `${secret}.md`
  await step('library.read', 'library.read', { relPath })
  await step('favorite', 'library.updateMeta', { relPath, patch: { favorite: true }, addFrontMatter: false })
  await step('rename', 'library.updateMeta', { relPath, patch: { title: `${secret} renamed` }, addFrontMatter: false })
  if (binding !== null) {
    await step('stale save', 'library.save', { text: `${secret} stale`, binding: { ...binding, sha256: '0'.repeat(64) }, folder: null, mode: 'normal', requestId: 'sweep-2' })
  }
  const deleted = await step('library.delete', 'library.delete', { relPath })
  await step('trash.list', 'trash.list', { query: secret })
  if (deleted !== null) {
    await step('trash.read', 'trash.read', { file: deleted.trashFile })
    await step('trash.restore', 'trash.restore', { file: deleted.trashFile, target: 'original', alternative: null, acceptModified: false })
  }
  await step('missing read', 'library.read', { relPath: `${secret}-missing.md` })
  await step('bad path', 'library.read', { relPath: `../${secret}.md` })
  await step('bad folder', 'library.save', { text: `${secret} x`, binding: null, folder: `../${secret}`, mode: 'normal', requestId: 'sweep-3' })
  await step('library.list', 'library.list', { folder: { kind: 'all' }, scope: 'all', tag: null, query: secret, refresh: true })
  await step('settings.update', 'settings.update', { patch: { optimizeInstruction: `${secret} instruction` } })
  const suggestion = await step('library.suggestMetadata', 'library.suggestMetadata', { text: `${secret} metadata` })
  if (suggestion?.metadata === null) log('metadata manual fallback')
  await step('optimize.start', 'optimize.start', { text: `${secret} optimize` })
  await pause(400)
  await step('optimize.followup', 'optimize.followup', { text: `${secret} again` })
  await pause(400)
  await step('optimize.state', 'optimize.state', {})
  log('sweep done')
}

const draft = await backend.request('draft.load', {})
log(`load ok ${JSON.stringify(draft.record?.text ?? null)}`)
if (script.typed !== null) {
  await backend.request('draft.save', { text: script.typed, selection: null, binding: null })
  log('save ok')
}
await server.start()
server.broadcast('status', { shortcut: null, tray: false, visible: false, locale: script.locale, rendererError: script.rendererError })
log('ready')

// 让进程一直活着，直到测试请它退出；测试目录被删掉时自己退出，不留孤儿进程。
setInterval(() => {
  let reason: string
  try {
    readFileSync(join(root, 'mock-script.json'))
    reason = readFileSync(join(root, 'quit'), 'utf8')
    // 测试刚建好文件、还没写进内容：下一轮再读。
    if (reason === '') return
    rmSync(join(root, 'quit'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).path?.endsWith('mock-script.json') === true) process.exit(0)
    return
  }
  quit(reason as ByeReason).catch(() => process.exit(1))
}, 20)
