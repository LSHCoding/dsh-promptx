// 配套小程序的主进程入口（构建为 lib/app/main.cjs，Electron 以「可执行文件 <安装副本目录> 参数…」启动时加载）。
// 顺序有讲究（V0.1.10 design-spec 4.1、4.2）：
// 1. 第一件事是挂好 stdout、stderr 的 error 监听；
// 2. 读启动参数，设应用名和 Electron 数据目录（必须在 app ready 和取单实例锁之前）；
// 3. 取单实例锁，然后才等 app ready、建窗口。
// 这里不 await 任何东西：Electron 要等主模块执行完才发 ready，顶层 await 会一直等下去。

import { app } from 'electron'
import { readAppBuild } from '../../local/app-build.ts'
import { CompanionApp } from './app.ts'
import { companionPaths, parseCompanionArgs, type CompanionArgs } from './args.ts'
import { createElectronPlatform } from './electron-platform.ts'
import { acquireAppLocks } from './instance-lock.ts'
import { errorCode, FileLogger } from './logger.ts'
import { installStdioGuard } from './stdio-guard.ts'

const stdio = installStdioGuard()

const parsed = parseCompanionArgs(process.argv)
if (parsed.ok) {
  main(parsed.args)
} else {
  // 例如有人直接运行 Electron：不在未知位置写任何文件，直接退出。
  stdio.writeStderr(`[promptx] ${parsed.problem}\n`)
  app.exit(2)
}

function main(args: CompanionArgs): void {
  const paths = companionPaths(args.root)
  app.setName('PromptX')
  // Electron 的单实例锁按这个目录区分，所以要先设好：不同数据目录的小程序互不影响。
  app.setPath('userData', paths.userData)

  const logger = new FileLogger({
    dir: paths.logDir,
    echo: (line) => {
      stdio.writeStderr(`[promptx] ${line}`)
    },
  })

  // 没有 Dock 图标、也没有主窗口以外的窗口：Electron 默认在最后一个窗口关闭时退出，这里改成什么都不做，
  // 窗口的关闭由 app.ts 拦成隐藏（审查 TC-11）。
  app.on('window-all-closed', () => {})

  const companion = new CompanionApp({
    platform: createElectronPlatform({ appDir: __dirname, logger }),
    args,
    paths,
    build: readAppBuild(__dirname),
    appDir: __dirname,
    logger,
    acquireLocks: onLost => acquireAppLocks({
      electronLock: () => app.requestSingleInstanceLock(),
      path: paths.appLock,
      onLost,
      logger,
    }),
  })

  // 主进程的未捕获异常默认会弹出 Electron 的错误对话框，对一个后台小程序来说比崩溃还糟。
  // 记下错误码和调用栈后退出，dsh 开着时由它重启。调用栈只留「at …」那些行：message 可能有好几行，
  // 里面可能引用了内容（例如 JSON.parse 报错会带上输入的一段），不能跟着 stack 一起写出去。
  // 只处理一次，并设一个兜底的强制退出。
  let crashed = false
  process.on('uncaughtException', (error) => {
    logger.error('main.uncaught-exception', { error: errorCode(error) })
    if (crashed) return
    crashed = true
    setTimeout(() => {
      process.exit(1)
    }, 3_000).unref()
    const frames = (error.stack ?? '').split('\n').filter(line => /^\s+at /.test(line)).join('\n')
    stdio.writeStderr(`[promptx] uncaught ${errorCode(error)}\n${frames}\n`)
    try {
      companion.crash(1)
    } catch {
      app.exit(1)
    }
  })
  // 未处理的拒绝只记日志：所有异步任务都经过 runTask，走到这个处理函数的是漏网的，不值得为它退出。
  process.on('unhandledRejection', (reason) => {
    logger.warn('main.unhandled-rejection', { error: errorCode(reason) })
  })

  companion.start()
  logger.info('start', { pid: process.pid, electron: process.versions.electron, platform: process.platform, launch: args.launch })
}
