// 冒烟测试（testing-plan 第 4 节，三平台 CI 必须通过）：用构建好的 lib/app 和真实的 Electron 运行时，
// 测试代码扮演 Host：下载并校验运行时 → 分离启动小程序 → 认证 → 窗口、界面、编辑器、草稿读取都就绪 →
// 系统关闭窗口只隐藏 → Host 断开后它还在运行，再连上的是同一个进程 → 请它退出后进程消失。
// 运行：pnpm smoke（先构建）。运行时缓存在 PROMPTX_SMOKE_RUNTIME_DIR（默认 <仓库>/.smoke-runtime）。

import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { CompanionConnector } from '../../src/companion/connector.ts'
import { buildLaunchSpec } from '../../src/companion/launch.ts'
import { RuntimeManager } from '../../src/companion/runtime.ts'
import { readAppBuild } from '../../src/local/app-build.ts'
import { pidAlive } from '../../src/local/process-utils.ts'
import type { LaunchSpec, RuntimeInstall } from '../../src/services.ts'
import { DEFAULT_APP_CONFIG, serializeSettings, settingsPath } from '../../src/settings/store.ts'
import type { SmokeReport } from '../../src/shared/protocol.ts'
import type { CompanionStatus, RuntimeSource } from '../../src/shared/types.ts'

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const runtimeRoot = process.env.PROMPTX_SMOKE_RUNTIME_DIR ?? join(repoRoot, '.smoke-runtime')
const source = (process.env.PROMPTX_SMOKE_RUNTIME_SOURCE ?? 'auto') as RuntimeSource
const profile = { name: 'smoke', hash: '5a0b3e5a0b3e5a0b' }
const appDir = join(repoRoot, 'lib', 'app')

let install: RuntimeInstall
const dataDirs: string[] = []

function tempDataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'promptx-smoke-'))
  dataDirs.push(dir)
  return dir
}

async function launchSpec(root: string): Promise<LaunchSpec> {
  return buildLaunchSpec({
    executable: install.executable,
    appDir,
    root,
    mode: 'smoke',
    // 故意带上会被项目 .env 设置的变量，检查 Host 不把它们传给小程序（审查 S10）。
    env: { ...process.env, PROMPTX_E2E: '1', PROMPTX_DATA_DIR: '/should/not/pass' },
    platform: process.platform,
  })
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => {
      setTimeout(() => {
        reject(new Error(`${what} 超过 ${ms} ms`))
      }, ms).unref()
    }),
  ])
}

beforeAll(async () => {
  const runtime = new RuntimeManager({ root: runtimeRoot, getSource: () => source, profile })
  try {
    install = await runtime.ensure()
  } finally {
    runtime.dispose()
  }
}, 20 * 60_000)

afterAll(() => {
  for (const dir of dataDirs) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

describe('companion smoke', () => {
  it('starts, authenticates, renders, hides on close, outlives its Host and stops on request', async () => {
    const root = tempDataDir()
    const spec = await launchSpec(root)
    expect(Object.keys(spec.env).filter(name => name.startsWith('PROMPTX_'))).toEqual([])
    expect(spec.env.ELECTRON_RUN_AS_NODE).toBeUndefined()
    writeFileSync(settingsPath(root), serializeSettings({
      // 冒烟测试用一个不会和测试机上的组合冲突的快捷键。
      config: { ...DEFAULT_APP_CONFIG, globalShortcut: 'Control+Alt+Shift+F8' },
      dsh: { locale: 'en', theme: 'system', skillDirs: [], agentsHome: null },
    }))

    const report = deferred<SmokeReport>()
    const statuses: CompanionStatus[] = []
    const connector = () => new CompanionConnector({
      root,
      profile: profile.name,
      readBuild: () => readAppBuild(appDir),
      prepareLaunch: () => Promise.resolve(spec),
      attach: (peer) => {
        peer.handle('optimize.state', () => ({ session: null }))
        peer.on('status', (status) => {
          statuses.push(status)
        })
        peer.on('smoke.report', (r) => {
          report.resolve(r)
        })
      },
      // 真实运行时出错时保留认证和退出原因，CI 才能定位超时发生在哪一步。
      logger: console,
      timings: { startWaitMs: 120_000 },
    })
    const first = connector()
    let pid: number | undefined
    first.start()
    try {
      const result = await within(report.promise, 180_000, 'smoke report')
      console.log(`smoke report on ${process.platform}-${process.arch}: ${JSON.stringify(result)}`)
      expect(result.windowCreated).toBe(true)
      expect(result.rendererReady).toBe(true)
      expect(result.editorMounted).toBe(true)
      expect(result.draftLoaded).toBe(true)
      expect(result.windowShown).toBe(true)
      expect(result.closeHides).toBe(true)
      expect(first.state()).toBe('running')
      expect(statuses.length).toBeGreaterThan(0)
      pid = first.pid()
      expect(pid).toBeDefined()

      // dsh 退出：小程序继续运行，下一个 dsh 连上的还是它。
      await first.close('host exits')
      await new Promise(r => setTimeout(r, 1_000))
      expect(pidAlive(pid!)).toBe(true)
      const second = connector()
      second.start()
      try {
        const deadline = Date.now() + 10_000
        while (second.state() !== 'running' && Date.now() < deadline) await new Promise(r => setTimeout(r, 50))
        expect(second.pid()).toBe(pid)
        const started = Date.now()
        await second.stop('update')
        expect(Date.now() - started).toBeLessThan(4_000)
        expect(pidAlive(pid!)).toBe(false)
        expect(readdirSync(join(root, 'run'))).toEqual([])
      } finally {
        await second.close('smoke cleanup')
      }
    } finally {
      await first.close('smoke cleanup')
      if (pid !== undefined && pidAlive(pid)) process.kill(pid, 'SIGKILL')
    }
  }, 5 * 60_000)
})
