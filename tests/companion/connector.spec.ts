// Host 一侧的连接（connector.ts、client.ts）和小程序一侧的真实 HostServer 经真实的 socket 对接。
// 小程序是 tests/fixtures/mock-app.ts：真实的独立进程，只是没有 Electron 和界面。

import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Socket } from 'node:net'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { background } from '../../src/background.ts'
import { CompanionConnector, DEFAULT_TIMINGS } from '../../src/companion/connector.ts'
import { buildLaunchSpec, spawnCompanion } from '../../src/companion/launch.ts'
import { readDiscovery } from '../../src/local/discovery.ts'
import { pidAlive } from '../../src/local/process-utils.ts'
import { encodeFrame } from '../../src/shared/ndjson.ts'
import type { ConnectorOptions, HostLogger, HostPeer, LaunchSpec } from '../../src/services.ts'
import { PromptxError } from '../../src/shared/errors.ts'
import { PROTOCOL_VERSION, type AuthResult } from '../../src/shared/protocol.ts'
import type { CompanionState, ErrorInfo } from '../../src/shared/types.ts'
import type { MockScript } from '../fixtures/mock-app.ts'
import { startFakeServer, type FakeServer } from '../fixtures/fake-server.ts'
import { failOnProcessProblems } from './process-traps.ts'
import { shortTempParent, waitFor } from './helpers.ts'

const MOCK = fileURLToPath(new URL('../fixtures/mock-app.ts', import.meta.url))
const BUILD_A = 'aaaaaaaaaaaa'
const BUILD_B = 'bbbbbbbbbbbb'

/** 测试用的短时序。心跳默认很慢：慢速机器上不能让它先决定断开的原因，测心跳的用例自己调快。 */
const FAST: NonNullable<ConnectorOptions['timings']> = {
  connectMs: 1_000,
  startWaitMs: 8_000,
  startPollMs: 20,
  reconnectWaitMs: 8_000,
  reconnectPollMs: 20,
  watchMs: 40,
  heartbeatMs: 60_000,
  heartbeatTimeoutMs: 60,
  heartbeatMissLimit: 3,
  restartWindowMs: 60_000,
  restartLimit: 3,
  backoffMs: [20, 40, 80],
  shutdownGraceMs: 1_000,
  exitWaitMs: 1_500,
  killWaitMs: 300,
}

failOnProcessProblems()

interface Harness {
  connector: CompanionConnector
  states: CompanionState[]
  errors: Array<ErrorInfo | undefined>
  ready: Array<{ peer: HostPeer; app: AuthResult }>
  processes: string[]
  warnings: string[]
  prepares: number
  spawns: number
}

let root = ''
const connectors: CompanionConnector[] = []
const manual: ChildProcess[] = []
const fakes: FakeServer[] = []

beforeEach(async () => {
  root = await mkdtemp(join(shortTempParent(), 'px-'))
  script({})
})

afterEach(async () => {
  for (const connector of connectors.splice(0)) await connector.close('test cleanup')
  await Promise.all(fakes.splice(0).map(fake => fake.close()))
  for (const child of manual.splice(0)) child.kill('SIGKILL')
  // 每个测试结束时不能留下任何模拟小程序进程。
  for (const pid of startedPids()) {
    if (pidAlive(pid)) process.kill(pid, 'SIGKILL')
  }
  await waitFor(() => startedPids().every(pid => !pidAlive(pid)), 'all companions gone')
  // 模拟小程序的工作目录就是 root：Windows 上进程刚结束时目录还会被占用一会儿。
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
})

function script(patch: Partial<MockScript>): void {
  writeFileSync(join(root, 'mock.json'), JSON.stringify({ version: '0.1.10', build: BUILD_A, mode: 'normal', ...patch }))
}

function events(): string[] {
  const file = join(root, 'events.txt')
  return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n') : []
}

/** 出现过这个事件的次数（不看进程号）。 */
function count(event: string): number {
  return events().filter(line => line.slice(line.indexOf(' ') + 1) === event).length
}

function startedPids(): number[] {
  return events().filter(line => line.includes(' start ')).map(line => Number(line.split(' ')[0]))
}

/** 菜单栏的退出、重启：小程序以这个原因说再见。 */
function quit(reason: string): void {
  writeFileSync(join(root, 'quit'), reason)
}

async function mockSpec(): Promise<LaunchSpec> {
  const spec = await buildLaunchSpec({ executable: process.execPath, appDir: MOCK, root, mode: 'normal', env: process.env, platform: 'darwin' })
  // Windows 上 Node 需要 SystemRoot 才能启动，按测试机的平台另补。
  return { ...spec, env: { ...spec.env, ...(process.env.SystemRoot === undefined ? {} : { SystemRoot: process.env.SystemRoot }) } }
}

/** 用户从启动入口打开小程序。 */
function openByUser(): ChildProcess {
  const child = spawn(process.execPath, [MOCK, `--promptx-companion=${root}`, '--promptx-mode=normal', '--promptx-launch=launcher'], { stdio: 'ignore' })
  child.on('error', () => {})
  manual.push(child)
  return child
}

function create(overrides: Partial<ConnectorOptions> = {}): Harness {
  const h: Harness = { states: [], errors: [], ready: [], processes: [], warnings: [], prepares: 0, spawns: 0 } as unknown as Harness
  const note = (format: string, ...args: unknown[]): void => {
    h.warnings.push([format, ...args].join(' '))
  }
  const logger: HostLogger = { debug: () => {}, info: () => {}, warn: note, error: note }
  h.connector = new CompanionConnector({
    root,
    profile: 'web',
    readBuild: () => ({ version: '0.1.10', build: BUILD_A }),
    prepareLaunch: () => {
      h.prepares += 1
      return mockSpec()
    },
    beforeSpawn: async () => {
      h.spawns += 1
    },
    attach: () => {},
    onReady: (peer, app) => {
      h.ready.push({ peer, app })
    },
    onProcess: (event) => {
      h.processes.push(`${event.type} ${event.pid}`)
    },
    onStateChange: (state, error) => {
      h.states.push(state)
      h.errors.push(error)
    },
    logger,
    timings: FAST,
    ...overrides,
  })
  connectors.push(h.connector)
  return h
}

async function running(h: Harness, nth = 1): Promise<number> {
  await waitFor(() => h.connector.state() === 'running' && h.ready.length >= nth, `running (${nth})`)
  return h.connector.pid()!
}

describe('starting and connecting', () => {
  it('launches the companion when none is running and authenticates both ways', async () => {
    const attached: HostPeer[] = []
    const statuses: unknown[] = []
    const h = create({
      attach: (peer) => {
        attached.push(peer)
        peer.on('status', (status) => {
          statuses.push(status)
        })
      },
    })
    h.connector.start()
    h.connector.start()
    const pid = await running(h)
    expect(startedPids()).toEqual([pid])
    expect(h.states).toEqual(['starting', 'waiting-runtime', 'starting', 'running'])
    expect(h.spawns).toBe(1)
    expect(h.connector.peer()).toBe(attached[0])
    expect(h.ready[0]?.app).toMatchObject({ pid, appVersion: '0.1.10', build: BUILD_A, electron: '44.0.0', settings: { effectiveLibraryDir: join(root, 'library') } })
    expect(h.processes).toEqual([`connected ${pid}`])
    // 小程序认证后马上补发的状态，attach 注册的监听收得到。
    await waitFor(() => statuses.length === 1, 'status')
    await expect(h.connector.peer()!.request('library.hasTitle', { title: 'taken' })).resolves.toEqual({ exists: true })
  })

  it('leaves the companion running on close() and finds it again', async () => {
    const first = create()
    first.connector.start()
    const pid = await running(first)
    await first.connector.close('dsh exits')
    expect(first.connector.state()).toBe('stopped')
    expect(first.connector.peer()).toBeNull()
    await waitFor(() => count('dsh none') === 1, 'companion noticed')
    expect(pidAlive(pid)).toBe(true)

    const second = create()
    second.connector.start()
    expect(await running(second)).toBe(pid)
    expect(second.prepares).toBe(0)
    expect(second.states).toEqual(['starting', 'running'])
    // 小程序还在用运行时：close() 之后不报告退出，也不再有任何动作。
    first.connector.start()
    await first.connector.restart()
    expect(first.connector.state()).toBe('stopped')
    expect(first.processes).toEqual([`connected ${pid}`])
  })

  it('ends up with one companion when two dsh processes start at once', async () => {
    const [a, b] = [create({ profile: 'a' }), create({ profile: 'b' })]
    a.connector.start()
    b.connector.start()
    expect(await running(a)).toBe(await running(b))
    // 没拿到单实例锁的那个自己退出。
    await waitFor(() => startedPids().filter(pid => pidAlive(pid)).length === 1, 'the other one left')
    // 最早连上的是当前的 dsh，它断开后换另一个。
    const [first, other] = events().some(line => line.endsWith('dsh 1 a')) ? [a, 'b'] : [b, 'a']
    await first.connector.close('dsh exits')
    await waitFor(() => count(`dsh 2 ${other}`) === 1, 'handover')
  })

  it('fails without retrying when the runtime cannot be prepared', async () => {
    let prepares = 0
    const h = create({
      prepareLaunch: () => {
        prepares += 1
        return Promise.reject(new PromptxError('promptx/runtime/download-failed', 'HTTP 404'))
      },
    })
    h.connector.start()
    await waitFor(() => h.connector.state() === 'failed', 'failed')
    expect(h.connector.error()).toEqual({ code: 'promptx/runtime/download-failed', detail: 'HTTP 404' })
    expect(h.connector.restartsExhausted()).toBe(false)
    await sleep(150)
    expect(prepares).toBe(1)
    expect(h.spawns).toBe(0)
  })

  it('drops a launch that is still waiting for the runtime when stopped', async () => {
    let signal: AbortSignal | undefined
    let release = (): void => {}
    const h = create({
      prepareLaunch: async (s) => {
        signal = s
        // 故意不理会中止信号：停止之后才拿到的启动命令也必须被丢弃。
        await new Promise<void>((resolve) => {
          release = resolve
        })
        return mockSpec()
      },
    })
    h.connector.start()
    await waitFor(() => signal !== undefined, 'prepareLaunch called')
    expect(h.connector.state()).toBe('waiting-runtime')
    await h.connector.stop('runtime-delete')
    expect(signal?.aborted).toBe(true)
    release()
    await sleep(150)
    expect(h.connector.state()).toBe('stopped')
    expect(startedPids()).toEqual([])
  })

  it('reports a broken attach() instead of retrying', async () => {
    const h = create({
      attach: () => {
        throw new Error('duplicate handler: x')
      },
    })
    h.connector.start()
    await waitFor(() => h.connector.state() === 'failed' || h.connector.state() === 'running', 'failed')
    expect(h.connector.error()).toEqual({ code: 'promptx/internal', detail: 'duplicate handler: x' })
  })

  it.runIf(process.platform !== 'win32')('survives an Electron that is missing or not executable', async () => {
    const electron = join(root, 'Electron')
    await writeFile(electron, '#!/bin/sh\nexit 0\n', { mode: 0o644 })
    for (const [executable, code] of [[join(root, 'nowhere'), 'ENOENT'], [electron, 'EACCES']] as const) {
      const h = create({ prepareLaunch: async () => ({ ...(await mockSpec()), executable }) })
      h.connector.start()
      await waitFor(() => h.connector.state() === 'failed', 'failed')
      expect(h.connector.error()?.code).toBe('promptx/companion/spawn-failed')
      expect(h.connector.error()?.detail).toContain(code)
      expect(h.spawns).toBe(3)
      expect(h.connector.restartsExhausted()).toBe(true)
      await h.connector.close('next case')
    }
  })
})

describe('losing the companion', () => {
  it('reports the exit code when the exit event arrives after the process is gone (Windows)', async () => {
    script({ mode: 'crash' })
    const h = create({
      spawn: (spec, onExit) => spawnCompanion(spec, (exit) => {
        setTimeout(() => {
          onExit(exit)
        }, 100)
      }),
    })
    h.connector.start()
    await waitFor(() => h.connector.state() === 'failed', 'failed')
    expect(h.connector.error()).toEqual({ code: 'promptx/companion/exited', detail: 'code 1' })
  })

  it('relaunches after a crash with backoff and stops after three failures', async () => {
    script({ mode: 'crash' })
    const h = create()
    h.connector.start()
    await waitFor(() => h.connector.state() === 'failed', 'failed')
    expect(startedPids()).toHaveLength(3)
    expect(h.connector.restartsExhausted()).toBe(true)
    expect(h.connector.error()).toEqual({ code: 'promptx/companion/exited', detail: 'code 1' })
    await waitFor(() => h.processes.length === 6, 'exits reported')
    expect(h.processes.filter(line => line.startsWith('exited')).map(line => Number(line.split(' ')[1])).sort()).toEqual(startedPids().sort())
    await sleep(200)
    expect(startedPids()).toHaveLength(3)

    // 手动重启重置失败计数。
    script({ mode: 'normal' })
    await h.connector.restart()
    await running(h, 4)
    expect(h.connector.restartsExhausted()).toBe(false)
    expect(h.connector.error()).toBeUndefined()
  })

  it('recovers from being killed from outside', async () => {
    const h = create()
    h.connector.start()
    const pid = await running(h)
    process.kill(pid, 'SIGKILL')
    expect(await running(h, 2)).not.toBe(pid)
    const lost = h.errors.find(error => error !== undefined)
    expect(lost?.code).toBe('promptx/companion/exited')
    expect(startedPids()).toHaveLength(2)
  })

  it('tells a companion whose interface keeps crashing by its exit code', async () => {
    script({ mode: 'exit-early' })
    const h = create()
    h.connector.start()
    await waitFor(() => h.connector.state() === 'failed', 'failed')
    expect(h.connector.error()).toEqual({ code: 'promptx/companion/renderer-gone', detail: 'code 3' })
    expect(startedPids()).toHaveLength(3)
  })

  it('ends a companion that never opens its endpoint and gives up after three tries', async () => {
    script({ mode: 'no-server' })
    const h = create({ timings: { ...FAST, startWaitMs: 600 } })
    h.connector.start()
    await waitFor(() => h.connector.state() === 'failed', 'failed')
    expect(h.connector.error()).toEqual({ code: 'promptx/companion/handshake-timeout' })
    expect(h.connector.restartsExhausted()).toBe(true)
    expect(startedPids().every(pid => !pidAlive(pid))).toBe(true)
  })

  it('gives up after three starts in a row that time out with the default proportions (P4)', async () => {
    script({ mode: 'no-server' })
    // 默认时序整体缩小到四十分之一：每次都等满启动超时，3 次早就超出了 30 秒。
    const timings = Object.fromEntries(Object.entries(DEFAULT_TIMINGS).map(([key, value]) => (
      [key, key.endsWith('Limit') ? value : Array.isArray(value) ? value.map(ms => ms / 40) : value / 40]
    ))) as typeof DEFAULT_TIMINGS
    const h = create({ timings })
    h.connector.start()
    await waitFor(() => h.connector.state() === 'failed', 'failed')
    expect(h.connector.restartsExhausted()).toBe(true)
    expect(h.spawns).toBe(3)
    expect(h.connector.error()).toEqual({ code: 'promptx/companion/handshake-timeout' })
  })

  it('counts from zero again after the companion ran for a while', async () => {
    const h = create({ timings: { ...FAST, restartWindowMs: 150 } })
    h.connector.start()
    for (let nth = 1; nth <= 5; nth++) {
      const pid = await running(h, nth)
      await sleep(200)
      process.kill(pid, 'SIGKILL')
    }
    await running(h, 6)
    expect(h.connector.restartsExhausted()).toBe(false)
  })

  it('kills a companion that stops answering heartbeats, then starts a new one', async () => {
    script({ mode: 'hang' })
    const h = create({ timings: { ...FAST, heartbeatMs: 40 } })
    h.connector.start()
    const pid = await running(h)
    script({ mode: 'normal' })
    await running(h, 2)
    expect(h.errors.find(error => error !== undefined)).toEqual({ code: 'promptx/companion/heartbeat-lost', detail: '3 heartbeats missed' })
    expect(pidAlive(pid)).toBe(false)
  })

  it('cancels a pending automatic restart when stopped during the backoff', async () => {
    script({ mode: 'crash' })
    const h = create({ timings: { ...FAST, backoffMs: [5_000] } })
    h.connector.start()
    await waitFor(() => h.connector.state() === 'restarting' && h.connector.error() !== undefined, 'restarting')
    await h.connector.stop('runtime-delete')
    expect(h.connector.state()).toBe('stopped')
    await sleep(100)
    expect(startedPids()).toHaveLength(1)
  })
})

describe('bye reasons', () => {
  it.each(['user-quit', 'shutdown', 'runtime-delete'])('does not start the companion again after bye %s, but connects when the user opens it', async (reason) => {
    const h = create()
    h.connector.start()
    await running(h)
    quit(reason)
    await waitFor(() => h.connector.state() === 'stopped', 'stopped')
    expect(h.connector.error()).toBeUndefined()
    await sleep(150)
    expect(startedPids()).toHaveLength(1)
    const pid = openByUser().pid
    expect(await running(h, 2)).toBe(pid)
    expect(h.prepares).toBe(1)
  })

  it('waits for a companion that restarts itself instead of starting its own', async () => {
    const h = create()
    h.connector.start()
    await running(h)
    quit('restart')
    await waitFor(() => h.connector.state() === 'restarting', 'restarting')
    // 小程序自己重新启动（app.relaunch），不是这里启动的。
    const relaunched = openByUser()
    expect(await running(h, 2)).toBe(relaunched.pid)
    expect(h.prepares).toBe(1)
    expect(h.states.filter(state => state === 'restarting')).toHaveLength(1)
  })

  it('starts the companion itself when it does not come back after bye restart', async () => {
    const h = create({ timings: { ...FAST, reconnectWaitMs: 100 } })
    h.connector.start()
    const pid = await running(h)
    quit('restart')
    expect(await running(h, 2)).not.toBe(pid)
    expect(h.prepares).toBe(2)
  })
})

describe('stop and restart', () => {
  it('asks the companion to leave and does not start it again', async () => {
    const h = create()
    h.connector.start()
    const pid = await running(h)
    await h.connector.stop('runtime-delete')
    expect(pidAlive(pid)).toBe(false)
    expect(count('shutdown runtime-delete')).toBe(1)
    expect(h.states.at(-1)).toBe('stopped')
    await waitFor(() => h.processes.includes(`exited ${pid}`), 'exit reported')
    await sleep(150)
    expect(startedPids()).toHaveLength(1)
    h.connector.start()
    await running(h, 2)
  })

  it('kills a companion that neither answers shutdown nor reacts to SIGTERM', async () => {
    script({ mode: 'stubborn' })
    const h = create({ timings: { ...FAST, shutdownGraceMs: 100, exitWaitMs: 100 } })
    h.connector.start()
    const pid = await running(h)
    await h.connector.stop('runtime-delete')
    expect(pidAlive(pid)).toBe(false)
    expect(h.connector.state()).toBe('stopped')
  })

  it('restarts with a new process', async () => {
    const h = create()
    h.connector.start()
    const pid = await running(h)
    await h.connector.restart()
    expect(await running(h, 2)).not.toBe(pid)
    expect(count('shutdown restart')).toBe(1)
    expect(pidAlive(pid)).toBe(false)
  })

  // 审查 H2：配置页的「重启」和插件卸载撞在一起时，重启不能在卸载之后又拉起一个进程。
  it('does not relaunch after close() when a restart was under way', async () => {
    const h = create()
    h.connector.start()
    const pid = await running(h)
    const restarting = h.connector.restart()
    await h.connector.close('host-closing')
    await restarting
    await sleep(150)
    // 新的启动命令还没准备好：旧的一点没动（P6）。
    expect(startedPids()).toEqual([pid])
    expect(pidAlive(pid)).toBe(true)
    expect(count('shutdown restart')).toBe(0)
    expect(h.connector.state()).toBe('stopped')
  })

  it('keeps the running companion when a restart cannot be prepared', async () => {
    let fail = false
    const h = create({ prepareLaunch: () => fail ? Promise.reject(new PromptxError('promptx/runtime/download-failed')) : mockSpec() })
    h.connector.start()
    const pid = await running(h)
    fail = true
    await h.connector.restart()
    await waitFor(() => h.warnings.some(line => line.includes('postponed')), 'postponed')
    expect(h.connector.state()).toBe('running')
    expect(h.connector.pid()).toBe(pid)
  })

  // P6：换到一半时 dsh 退出、插件停用。
  it.each(['normal', 'stubborn'] as const)('close() finishes a replacement that has begun, within 4 s and without leaving timers (%s companion)', async (mode) => {
    const refedTimers = () => process.getActiveResourcesInfo().filter(name => name === 'Timeout').length
    const timersBefore = refedTimers()
    script({ mode })
    const h = create({ timings: DEFAULT_TIMINGS })
    h.connector.start()
    const pid = await running(h)
    script({ mode: 'normal' })
    await h.connector.restart()
    await waitFor(() => count('shutdown restart') === 1, 'old one asked to leave')
    const started = performance.now()
    await h.connector.close('host-closing')
    expect(performance.now() - started).toBeLessThan(4_000)
    expect(pidAlive(pid)).toBe(false)
    expect(h.connector.state()).toBe('stopped')
    expect(h.states.at(-1)).toBe('stopped')
    expect(refedTimers()).toBeLessThanOrEqual(timersBefore)
    await waitFor(() => startedPids().length === 2, 'new companion up')
    expect(pidAlive(startedPids()[1] ?? 0)).toBe(true)
  })

  it('does not start a new one when stop() arrives during a replacement, even if close() follows', async () => {
    const h = create()
    h.connector.start()
    const pid = await running(h)
    await h.connector.restart()
    await waitFor(() => count('shutdown restart') === 1, 'old one asked to leave')
    const stopping = h.connector.stop('runtime-delete')
    await h.connector.close('host-closing')
    await stopping
    expect(pidAlive(pid)).toBe(false)
    await sleep(150)
    expect(startedPids()).toEqual([pid])
  })

  it('starts again when restart() arrives while stop() waits for a replacement', async () => {
    const h = create()
    h.connector.start()
    await running(h)
    await h.connector.restart()
    await waitFor(() => count('shutdown restart') === 1, 'old one asked to leave')
    const stopping = h.connector.stop('runtime-delete')
    await h.connector.restart()
    await stopping
    await running(h, 2)
    expect(startedPids().filter(pid => pidAlive(pid))).toHaveLength(1)
  })

  it('launches nothing when close() interrupts the first import after a restart click', async () => {
    let imported = false
    const h = create({
      // 像 legacy-import.ts 等旧版 dsh 退出那样：被打断就返回，没有导入。
      beforeSpawn: signal => new Promise((resolve) => {
        const timer = setTimeout(() => {
          imported = true
          resolve()
        }, 5_000)
        signal.addEventListener('abort', () => {
          clearTimeout(timer)
          resolve()
        }, { once: true })
      }),
    })
    h.connector.start()
    await waitFor(() => h.prepares === 1, 'waiting to import')
    await h.connector.restart()
    await waitFor(() => h.prepares === 2, 'waiting to import again')
    await sleep(50)
    await h.connector.close('host-closing')
    await sleep(150)
    expect(imported).toBe(false)
    expect(startedPids()).toEqual([])
  })

  it('lets a later stop() win over a restart that is still stopping', async () => {
    const h = create()
    h.connector.start()
    await running(h)
    await Promise.all([h.connector.restart(), h.connector.stop('runtime-delete')])
    await sleep(150)
    expect(startedPids()).toHaveLength(1)
    expect(h.connector.state()).toBe('stopped')
    h.connector.start()
    await running(h, 2)
  })

  it.runIf(process.platform !== 'win32')('restart() ends an unreachable companion only when its arguments match', async () => {
    // 一个活着但连不上的进程：发现文件指着它，端点没人在听。
    script({ mode: 'no-server' })
    const child = openByUser()
    await waitFor(() => startedPids().length === 1, 'started')
    const run = join(root, 'run')
    execFileSync('mkdir', ['-p', run])
    writeFileSync(join(run, 'token'), 'a'.repeat(64))
    writeFileSync(join(run, 'companion.json'), JSON.stringify({ version: 1, pid: child.pid, endpoint: join(run, `s-${'0'.repeat(32)}.sock`) }))
    script({ mode: 'normal' })

    const wary = create({ commandLine: () => Promise.resolve(`node app --promptx-companion=${root} other --promptx-mode=normal`), spawn: () => ({ pid: undefined }) })
    await wary.connector.restart()
    await waitFor(() => wary.warnings.some(line => line.includes('leaving it alone')), 'left alone')
    await waitFor(() => wary.spawns === 1, 'went on')
    expect(pidAlive(child.pid!)).toBe(true)
    await wary.connector.close('next case')

    const h = create()
    await h.connector.restart()
    expect(await running(h)).not.toBe(child.pid)
    expect(pidAlive(child.pid!)).toBe(false)
  })
})

describe('updating a running companion', () => {
  it('replaces an older version', async () => {
    script({ version: '0.1.9' })
    const old = openByUser()
    await waitFor(() => readDiscovery(root) !== null, 'old companion')
    const h = create({
      prepareLaunch: () => {
        script({ version: '0.1.10' })
        return mockSpec()
      },
    })
    h.connector.start()
    expect(await running(h, 2)).not.toBe(old.pid)
    expect(count('shutdown update')).toBe(1)
    // 准备期间旧的照常用（P2）。
    expect(h.states).toEqual(['starting', 'running', 'restarting', 'starting', 'running'])
    expect(h.ready.map(({ app }) => app.appVersion)).toEqual(['0.1.9', '0.1.10'])
  })

  it('replaces another build of the same version only once', async () => {
    script({ build: BUILD_B })
    openByUser()
    await waitFor(() => readDiscovery(root) !== null, 'other build')
    // 换上去的还是别的构建（另一个 dsh 又换回来了）：不再替换，否则两个 dsh 会没完没了。
    const h = create({ timings: { ...FAST, reconnectWaitMs: 100 } })
    h.connector.start()
    await running(h, 2)
    expect(count('shutdown update')).toBe(1)
    quit('restart')
    await waitFor(() => h.connector.state() !== 'running', 'left')
    await running(h, 3)
    await sleep(100)
    expect(count('shutdown update')).toBe(1)
  })

  it('uses a newer companion with the same protocol as it is', async () => {
    script({ version: '0.2.0' })
    const newer = openByUser()
    await waitFor(() => readDiscovery(root) !== null, 'newer companion')
    const h = create()
    h.connector.start()
    expect(await running(h)).toBe(newer.pid)
    expect(h.prepares).toBe(0)
  })

  it('keeps using the old one when the update cannot be prepared', async () => {
    script({ version: '0.1.9' })
    const old = openByUser()
    await waitFor(() => readDiscovery(root) !== null, 'old companion')
    const h = create({ prepareLaunch: () => Promise.reject(new PromptxError('promptx/runtime/download-failed')) })
    h.connector.start()
    expect(await running(h)).toBe(old.pid)
    await waitFor(() => h.warnings.some(line => line.includes('postponed')), 'postponed')
    expect(h.connector.state()).toBe('running')
    expect(count('shutdown update')).toBe(0)
  })

  it('stops at protocol-mismatch when the companion is newer, without touching it', async () => {
    const bystander = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
    manual.push(bystander)
    const fake = await startFakeServer(root, { protocol: PROTOCOL_VERSION + 1, version: '0.2.0', pid: bystander.pid! })
    fakes.push(fake)
    const h = create()
    h.connector.start()
    await waitFor(() => h.connector.state() === 'failed', 'failed')
    expect(h.connector.error()).toEqual({ code: 'promptx/companion/protocol-mismatch', detail: `host ${PROTOCOL_VERSION}, companion ${PROTOCOL_VERSION + 1}` })
    expect(h.connector.restartsExhausted()).toBe(false)
    expect(h.connector.peer()).toBeNull()
    // 一直是同一个小程序：不反复去连。
    await sleep(200)
    expect(fake.connections()).toBe(1)
    expect(fake.requests()).toEqual(['hello', 'auth'])
    expect(pidAlive(bystander.pid!)).toBe(true)
  })

  it('replaces an older companion that speaks another protocol', async () => {
    const old = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
    manual.push(old)
    const fake = await startFakeServer(root, {
      protocol: PROTOCOL_VERSION - 1,
      version: '0.1.9',
      pid: old.pid!,
      onShutdown: () => {
        old.kill('SIGKILL')
        fake.close().catch(() => {})
      },
    })
    fakes.push(fake)
    const h = create()
    h.connector.start()
    expect(await running(h)).not.toBe(old.pid)
    expect(fake.requests()).toEqual(['hello', 'auth', 'shutdown'])
  })

  /** 一个和小程序无关的进程，假的小程序报它的进程号。 */
  function bystander(): number {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
    manual.push(child)
    return child.pid!
  }

  /** 准备更新要等测试放行。 */
  function heldPrepare() {
    const gate = Promise.withResolvers<undefined>()
    const state = { called: 0, open: () => { gate.resolve(undefined) } }
    return { state, prepareLaunch: async () => {
      state.called += 1
      await gate.promise
      return mockSpec()
    } }
  }

  it('keeps an older companion usable while the update is prepared, and a user quit meanwhile sticks (P1, P2)', async () => {
    script({ version: '0.1.9' })
    const old = openByUser()
    await waitFor(() => readDiscovery(root) !== null, 'old companion')
    const { state, prepareLaunch } = heldPrepare()
    const h = create({ prepareLaunch, timings: { ...FAST, heartbeatMs: 20 } })
    h.connector.start()
    expect(await running(h)).toBe(old.pid)
    await waitFor(() => state.called === 1, 'preparing')
    await expect(h.connector.peer()!.request('library.hasTitle', { title: 'taken' })).resolves.toEqual({ exists: true })
    quit('user-quit')
    await waitFor(() => h.connector.state() === 'stopped', 'stopped')
    state.open()
    await sleep(200)
    expect(h.connector.state()).toBe('stopped')
    expect(startedPids()).toEqual([old.pid])
  })

  it.each(['user-quit', null])('does not signal a companion with another protocol whose connection closed during the update (bye %s) (P1)', async (bye) => {
    const pid = bystander()
    let socket!: Socket
    const fake = await startFakeServer(root, { protocol: PROTOCOL_VERSION - 1, version: '0.1.9', pid, onAuthenticated: (s) => { socket = s } })
    fakes.push(fake)
    const { state, prepareLaunch } = heldPrepare()
    const h = create({ prepareLaunch })
    h.connector.start()
    await waitFor(() => state.called === 1, 'preparing')
    expect(h.connector.peer()).toBeNull()
    expect(h.processes).toEqual([`connected ${pid}`])
    if (bye !== null) socket.write(encodeFrame({ jsonrpc: '2.0', method: 'bye', params: { reason: bye } }))
    await sleep(50)
    await fake.close()
    if (bye === null) await waitFor(() => state.called === 2, 'preparing again')
    else await waitFor(() => h.connector.state() === 'stopped', 'stopped')
    state.open()
    if (bye === null) await running(h)
    else await sleep(150)
    expect(startedPids()).toHaveLength(bye === null ? 1 : 0)
    expect(pidAlive(pid)).toBe(true)
    expect(fake.requests()).toEqual(['hello', 'auth'])
  })

  it.each([PROTOCOL_VERSION, PROTOCOL_VERSION - 1])('waits for the runtime lease before preparing an update (protocol %d) (P3)', async (protocol) => {
    const fake = await startFakeServer(root, { protocol, version: '0.1.9', pid: bystander() })
    fakes.push(fake)
    const lease = Promise.withResolvers<undefined>()
    const { state, prepareLaunch } = heldPrepare()
    const h = create({ prepareLaunch, onProcess: async () => { await lease.promise } })
    h.connector.start()
    await waitFor(() => fake.requests().includes('auth'), 'connected')
    await sleep(100)
    expect(state.called).toBe(0)
    lease.resolve(undefined)
    await waitFor(() => state.called === 1, 'preparing')
  })

  it('does not update when the lease cannot be written (P3)', async () => {
    fakes.push(await startFakeServer(root, { version: '0.1.9', pid: bystander() }))
    const h = create({ onProcess: () => Promise.reject(new Error('ENOSPC')) })
    h.connector.start()
    await running(h)
    await waitFor(() => h.warnings.some(line => line.includes('postponed')), 'postponed')
    expect(h.prepares).toBe(0)
  })

  it.each([PROTOCOL_VERSION, PROTOCOL_VERSION - 1])('replaces the older companion that won the start race, once (protocol %d) (P5)', async (protocol) => {
    let spawned = 0
    const pid = bystander()
    const h = create({
      spawn: (spec, onExit) => {
        spawned += 1
        if (spawned > 1) return spawnCompanion(spec, onExit)
        // 自己启动的没拿到锁，以 0 退出；连上的是另一个 dsh 启动的旧版本。
        onExit({ code: 0, signal: null })
        background(console, 'fake', startFakeServer(root, {
          protocol,
          version: '0.1.9',
          pid,
          onShutdown: () => {
            process.kill(pid, 'SIGKILL')
            background(console, 'fake', fakes[0]!.close())
          },
        }).then(fake => fakes.push(fake)))
        return { pid: undefined }
      },
    })
    h.connector.start()
    await waitFor(() => h.ready.at(-1)?.app.appVersion === '0.1.10', 'own version running')
    expect(fakes[0]!.requests()).toEqual(['hello', 'auth', 'shutdown'])
    expect(spawned).toBe(2)
  })

  it('does not go round in circles when the replacement is an older version again (P5)', async () => {
    script({ version: '0.1.9' })
    openByUser()
    await waitFor(() => readDiscovery(root) !== null, 'old companion')
    const h = create()
    h.connector.start()
    await running(h, 2)
    await sleep(200)
    expect(count('shutdown update')).toBe(1)
    expect(h.connector.state()).toBe('running')
  })

  it('restart() after a protocol mismatch only connects again and leaves the newer companion alone (P7)', async () => {
    const pid = bystander()
    const fake = await startFakeServer(root, { protocol: PROTOCOL_VERSION + 1, version: '0.2.0', pid })
    fakes.push(fake)
    const h = create({ commandLine: () => Promise.resolve(`Electron app --promptx-companion=${root} --promptx-mode=normal`) })
    h.connector.start()
    await waitFor(() => h.connector.state() === 'failed', 'failed')
    await h.connector.restart()
    await waitFor(() => fake.connections() === 2 && h.connector.state() === 'failed', 'failed again')
    expect(h.connector.error()?.code).toBe('promptx/companion/protocol-mismatch')
    await sleep(150)
    expect(fake.requests()).toEqual(['hello', 'auth', 'hello', 'auth'])
    expect(pidAlive(pid)).toBe(true)
    expect(startedPids()).toEqual([])
  })

  it.runIf(process.platform !== 'win32')('stop(runtime-delete) refuses when it cannot end the companion (P3)', async () => {
    const pid = bystander()
    fakes.push(await startFakeServer(root, { silent: true, pid }))
    const kill = process.kill.bind(process)
    const spy = vi.spyOn(process, 'kill').mockImplementation((target, signal) => signal === 0 ? kill(target, signal) : true)
    try {
      const h = create({ timings: { ...FAST, connectMs: 50, killWaitMs: 50 }, commandLine: () => Promise.resolve(`Electron app --promptx-companion=${root} --promptx-mode=normal`) })
      await expect(h.connector.stop('runtime-delete')).rejects.toMatchObject({ code: 'promptx/runtime/in-use' })
      expect(h.connector.state()).toBe('stopped')
    } finally {
      spy.mockRestore()
    }
  })

  it('stop(runtime-delete) asks a companion it is not connected to, too (P3)', async () => {
    const pid = bystander()
    const fake = await startFakeServer(root, {
      protocol: PROTOCOL_VERSION + 1,
      version: '0.2.0',
      pid,
      onShutdown: () => {
        process.kill(pid, 'SIGKILL')
        background(console, 'fake', fake.close())
      },
    })
    fakes.push(fake)
    const h = create()
    h.connector.start()
    await waitFor(() => h.connector.state() === 'failed', 'failed')
    await h.connector.stop('runtime-delete')
    expect(fake.requests()).toEqual(['hello', 'auth', 'hello', 'auth', 'shutdown'])
    expect(h.connector.state()).toBe('stopped')
  })
})

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}
