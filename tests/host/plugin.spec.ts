// Host 组装（src/host.ts）的集成测试（testing-plan 第 3 节 tests/host/plugin.spec.ts，审查 F7；V0.1.10 design-spec 5.5）：
// 真实的 cordis Context + dsh 存储栈加载 src/index.ts，运行时目录里放一个假的「Electron」，它其实是一段 shell 脚本，
// 用 Node 跑 tests/fixtures/host-companion.ts。覆盖：首次导入、小程序不随 Host 退出、两个 Host 共用一个小程序、
// 重启和卸载撞在一起（审查 H2）、配置页的读和写、外观和技能目录同步、小程序上报的语言和界面崩溃（审查 F5、CR-03）。
// 假的可执行文件是 shell 脚本，Windows 上跑不了，这些用例在 Windows 上跳过（Windows 的 CI 仍然跑其余单测和冒烟测试）。

import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CompanionConnector } from '../../src/companion/connector.ts'
import { pidAlive } from '../../src/local/process-utils.ts'
import { profileHash } from '../../src/paths.ts'
import type { LlmChunk, LlmLike } from '../../src/services.ts'
import { readSettings, serializeSettings } from '../../src/settings/store.ts'
import { PromptxError } from '../../src/shared/errors.ts'
import type { AppConfig } from '../../src/shared/types.ts'
import { failOnProcessProblems } from '../companion/process-traps.ts'
import { DEFAULT_APP_CONFIG } from '../fixtures/app-config.ts'
import { cleanupHarnesses, eventEnding, leases, setup, sleep, tempDir, waitFor, type Harness } from './harness.ts'

failOnProcessProblems()

afterEach(async () => {
  vi.unstubAllEnvs()
  await cleanupHarnesses()
})

const running = (h: Harness) => waitFor(async () => (await h.status()).companion.state === 'running', 'running')

/** 模拟 dsh 的 settings 服务：外观偏好和写配置。 */
function fakeSettings(ctx: Context) {
  const updates: unknown[] = []
  const values = { locale: 'zh-CN', theme: 'dark' }
  let fail = false
  ctx.provide('settings', {
    configure: () => () => {},
    describe: () => [{ ns: 'locale', value: { preference: values.locale } }, { ns: 'ui-theme', value: { preference: values.theme } }],
    update: (ns: string, patch: object) => {
      if (fail) return Promise.reject(new Error('profile file is read-only'))
      updates.push([ns, patch])
      return Promise.resolve()
    },
  })
  return {
    updates,
    values,
    failNext: () => { fail = true },
    changed: (ns: string) => { (ctx.emit as unknown as (name: string, ns: string) => void)('settings/document-updated', ns) },
  }
}

describe.skipIf(process.platform === 'win32')('PromptX Host wiring', () => {
  it('imports the old draft and settings, starts the companion and leaves it running when dsh exits', async () => {
    const h = await setup({ typed: null })
    const unit = `promptx_draft_${profileHash('host-test')}`
    const legacy = `${JSON.stringify({
      unit: { name: unit, version: 1 }, global: null,
      tables: { draft: { current: { version: 1, text: '旧草稿', selection: null, binding: null, updatedAt: '2026-12-01T00:00:00.000Z' } } },
    }, null, 2)}\n`
    await mkdir(join(h.home, 'storages'))
    await writeFile(join(h.home, 'storages', `${unit}.json`), legacy)
    const fiber = h.start({ convertYen: false, runtimeSource: 'mirror' })
    await running(h)
    expect(await eventEnding(h, ' load ok "旧草稿"')).toBeTruthy()
    expect(await readFile(join(h.home, 'storages', `${unit}.json`), 'utf8')).toBe(legacy)
    const stored = readSettings(h.root)
    expect(stored.state === 'ok' && stored.settings.config.convertYen).toBe(false)
    expect(JSON.stringify(stored)).not.toContain('runtimeSource')
    expect((await h.status()).config).toMatchObject({ convertYen: false, runtimeSource: 'mirror' })
    await waitFor(async () => (await leases(h.home)).length === 1, 'lease')

    await fiber.dispose()
    const [pid] = await h.starts()
    await sleep(200)
    expect(pidAlive(pid!)).toBe(true)
    expect(await leases(h.home)).toHaveLength(1)
    expect(await h.events()).not.toContainEqual(expect.stringContaining('shutdown'))

    // dsh 再启动：连上原来那个，不重开，也不再导入。
    const again = h.start()
    await running(h)
    expect(await h.starts()).toEqual([pid])
    expect((await h.status()).companionPid).toBe(pid)
    expect((await h.status()).config.convertYen).toBe(false)
    await again.dispose()
  })

  it('runs the companion from an installed copy and writes the launcher entry on macOS', async () => {
    const h = await setup()
    const fiber = h.start()
    await running(h)
    expect(await readdir(join(h.root, 'app'))).toEqual(['0.1.10-aaaaaaaaaaaa'])
    if (process.platform === 'darwin') {
      const script = await readFile(join(h.root, 'PromptX for dsh.app', 'Contents', 'MacOS', 'promptx'), 'utf8')
      expect(script).toContain(join(h.root, 'app', '0.1.10-aaaaaaaaaaaa'))
    }
    await fiber.dispose()
  })

  it.each([undefined, { convertMiddleDot: false, convertYen: false }])('provides input conversion settings through Config defaults and explicit values: %j', async (options) => {
    const h = await setup()
    const fiber = h.start(options)
    await running(h)
    const expected = options ?? { convertMiddleDot: true, convertYen: true }
    expect((await h.status()).config).toMatchObject(expected)
    await fiber.dispose()
  })

  it('lets two dsh processes share one companion', async () => {
    const h = await setup()
    const first = h.start()
    await running(h)
    const second = h.start()
    await waitFor(async () => (await h.events()).length > 0 && (await h.status()).companion.state === 'running', 'second running')
    await sleep(300)
    expect(await h.starts()).toHaveLength(1)
    await first.dispose()
    // 第一个走了，换第二个当「连着的 dsh」。
    await eventEnding(h, ' dsh 2 host-test')
    const [pid] = await h.starts()
    expect(pidAlive(pid!)).toBe(true)
    expect((await h.status()).companion.state).toBe('running')
    await second.dispose()
    await eventEnding(h, ' dsh none')
  })

  it('finishes the restart when the plugin unloads in the middle of it, so PromptX does not disappear (P6)', async () => {
    const h = await setup()
    const fiber = h.start()
    await running(h)
    const restarting = h.post('/api/dsh-promptx/companion', { action: 'restart' })
    await eventEnding(h, ' shutdown restart')
    await fiber.dispose()
    await restarting
    await waitFor(async () => (await h.starts()).length === 2, 'the new one')
    expect(await eventEnding(h, ' load ok "flushed on shutdown"')).toBeTruthy()
    await sleep(500)
    const pids = await h.starts()
    expect(pids).toHaveLength(2)
    expect(pids.map(pid => pidAlive(pid))).toEqual([false, true])
  })

  it('leaves the companion alone when a restart request arrives after the plugin unloaded', async () => {
    const h = await setup()
    const fiber = h.start()
    await running(h)
    // 路由要先读完请求体才调用重启，卸载抢在了前面。
    const restarting = h.post('/api/dsh-promptx/companion', { action: 'restart' })
    await fiber.dispose()
    await restarting
    await sleep(500)
    const pids = await h.starts()
    expect(pids).toHaveLength(1)
    expect(pidAlive(pids[0]!)).toBe(true)
  })

  it('restarts the companion from the config page after it wrote its draft', async () => {
    const h = await setup()
    const fiber = h.start()
    await running(h)
    const [before] = await h.starts()
    expect((await h.post('/api/dsh-promptx/companion', { action: 'restart' })).status).toBe(200)
    await waitFor(async () => (await h.starts()).length === 2, 'second start')
    await running(h)
    expect(await eventEnding(h, ' load ok "flushed on shutdown"')).toBeTruthy()
    expect(pidAlive(before!)).toBe(false)
    const [, after] = await h.starts()
    await waitFor(async () => (await h.status()).companionPid === after, 'new pid')
    // 旧进程退出的消息晚到时不能把新的进程号清掉。
    await sleep(700)
    expect((await h.status()).companionPid).toBe(after)
    await fiber.dispose()
  })

  it('stays stopped after the user quits the companion, and starts it again on request', async () => {
    const h = await setup()
    const fiber = h.start()
    await running(h)
    await h.quit('user-quit')
    await waitFor(async () => (await h.status()).companion.state === 'stopped', 'stopped')
    await waitFor(async () => (await h.status()).companionPid === undefined, 'pid cleared')
    await waitFor(async () => (await leases(h.home)).length === 0, 'lease released')
    await sleep(500)
    expect(await h.starts()).toHaveLength(1)
    for (const action of ['show', 'settings']) {
      const response = await h.post('/api/dsh-promptx/companion', { action })
      expect(response).toMatchObject({ status: 409, body: { error: { code: 'promptx/channel/closed' } } })
    }
    await h.post('/api/dsh-promptx/companion', { action: 'restart' })
    await waitFor(async () => (await h.starts()).length === 2, 'second start')
    await running(h)
    await fiber.dispose()
  })

  it('stops the companion before deleting the runtime', async () => {
    const h = await setup()
    const fiber = h.start()
    await running(h)
    const response = await h.post('/api/dsh-promptx/runtime', { action: 'delete' })
    expect(response).toMatchObject({ status: 200, body: { ok: true } })
    expect(await eventEnding(h, ' quit runtime-delete')).toBeTruthy()
    const [pid] = await h.starts()
    expect(pidAlive(pid!)).toBe(false)
    expect((await h.status()).runtime.state).toBe('missing')
    await fiber.dispose()
  })

  it('refuses to delete the runtime while a companion it cannot stop is running (P3)', async () => {
    const h = await setup()
    const fiber = h.start()
    await running(h)
    const stop = vi.spyOn(CompanionConnector.prototype, 'stop').mockRejectedValueOnce(new PromptxError('promptx/runtime/in-use'))
    const response = await h.post('/api/dsh-promptx/runtime', { action: 'delete' })
    stop.mockRestore()
    expect(response).toMatchObject({ status: 409, body: { error: { code: 'promptx/runtime/in-use' } } })
    expect((await h.status()).runtime.state).toBe('ready')
    await fiber.dispose()
  })

  it('shows the companion and opens its settings window from the config page', async () => {
    const h = await setup()
    const fiber = h.start()
    await running(h)
    await h.post('/api/dsh-promptx/companion', { action: 'show' })
    await h.post('/api/dsh-promptx/companion', { action: 'settings' })
    await eventEnding(h, ' command show')
    await eventEnding(h, ' command settings')
    await fiber.dispose()
  })

  it('shows a renderer crash on the config page while the companion keeps running (CR-03)', async () => {
    const h = await setup({ rendererError: { code: 'promptx/companion/renderer-gone', detail: 'crashed' } })
    const fiber = h.start()
    await waitFor(async () => (await h.status()).companion.error !== undefined, 'renderer error')
    const status = await h.status()
    expect(status.companion.state).toBe('running')
    expect(status.companion.error).toEqual({ code: 'promptx/companion/renderer-gone', detail: 'crashed' })
    await fiber.dispose()
  })
})

describe.skipIf(process.platform === 'win32')('settings on the dsh page (V0.1.10 design-spec 5.5)', () => {
  const save = (h: Harness, patch: Partial<AppConfig> & { runtimeSource?: string }) => h.post('/api/dsh-promptx/config', { patch })

  it('saves runtimeSource in dsh and everything else through the companion', async () => {
    let dsh!: ReturnType<typeof fakeSettings>
    const h = await setup({}, (ctx) => { dsh = fakeSettings(ctx) })
    const fiber = h.start()
    await running(h)
    expect((await save(h, { globalShortcut: 'ctrl+alt+k', convertYen: false })).body).toEqual({ ok: true })
    expect(dsh.updates).toEqual([])
    const stored = readSettings(h.root)
    expect(stored.state === 'ok' && stored.settings.config).toMatchObject({ globalShortcut: 'Control+Alt+K', convertYen: false })
    expect((await h.status()).config).toMatchObject({ globalShortcut: 'Control+Alt+K', convertYen: false, runtimeSource: 'auto' })

    expect((await save(h, { runtimeSource: 'mirror' })).body).toEqual({ ok: true })
    expect(dsh.updates).toEqual([['promptx', { runtimeSource: 'mirror' }]])
    expect((await save(h, { runtimeSource: 'official', convertYen: true })).body).toEqual({ ok: true })
    expect(dsh.updates.at(-1)).toEqual(['promptx', { runtimeSource: 'official' }])
    expect((await h.status()).config.convertYen).toBe(true)
    await fiber.dispose()
  })

  it('writes nothing anywhere when one field is invalid', async () => {
    let dsh!: ReturnType<typeof fakeSettings>
    const h = await setup({}, (ctx) => { dsh = fakeSettings(ctx) })
    const fiber = h.start()
    await running(h)
    expect((await save(h, { runtimeSource: 'cdn', convertYen: false })).body).toEqual({ ok: false, errors: { runtimeSource: 'value-invalid' } })
    expect((await save(h, { runtimeSource: 'mirror', convertYen: false, globalShortcut: 'P' })).body)
      .toEqual({ ok: false, errors: { globalShortcut: 'shortcut-invalid' } })
    expect((await save(h, { unknown: 1 } as never)).body).toMatchObject({ ok: false, error: { code: 'promptx/internal' } })
    expect(dsh.updates).toEqual([])
    expect((await h.status()).config.convertYen).toBe(true)
    dsh.failNext()
    expect((await save(h, { runtimeSource: 'mirror' })).body).toMatchObject({ ok: false, error: { code: 'promptx/settings/unavailable' } })
    await fiber.dispose()
  })

  it('while the companion is not connected shows its settings file, refuses its fields and still saves runtimeSource', async () => {
    let dsh!: ReturnType<typeof fakeSettings>
    const h = await setup({}, (ctx) => { dsh = fakeSettings(ctx) })
    const config = { ...DEFAULT_APP_CONFIG, globalShortcut: 'Control+Alt+J', libraryDir: '/prompts' }
    await writeFile(join(h.root, 'settings.json'), serializeSettings({ config, dsh: { locale: null, theme: 'system', skillDirs: [], agentsHome: null } }))
    // 旧 Config 里的值不再算数。
    const fiber = h.start({ globalShortcut: 'Control+Alt+Q' })
    await running(h)
    await h.quit('user-quit')
    await waitFor(async () => (await h.status()).companion.state === 'stopped', 'stopped')
    expect(await h.status()).toMatchObject({ config: { ...config, runtimeSource: 'auto' }, effectiveLibraryDir: '/prompts' })
    expect((await save(h, { convertYen: false })).body).toEqual({ ok: false, errors: {}, error: { code: 'promptx/channel/closed' } })
    expect((await save(h, { runtimeSource: 'mirror', convertYen: false })).body).toMatchObject({ ok: false, error: { code: 'promptx/channel/closed' } })
    expect(dsh.updates).toEqual([])
    expect((await save(h, { runtimeSource: 'mirror' })).body).toEqual({ ok: true })
    expect(dsh.updates).toHaveLength(1)
    await fiber.dispose()

    // 重新加载插件，还没连上时就从设置文件读。
    const again = h.start()
    await waitFor(async () => (await h.status()).config.globalShortcut === 'Control+Alt+J', 'settings file')
    await again.dispose()
  })

  it('tells the companion the appearance and skill folders of dsh, on connect and on change', async () => {
    let dsh!: ReturnType<typeof fakeSettings>
    vi.stubEnv('DSH_AGENTS_HOME', '/from/env')
    const h = await setup({}, (ctx) => {
      dsh = fakeSettings(ctx)
      ctx.provide('configEditor', {
        entries: () => [{ options: { name: '@deepseek-ai/dsh-skill-filesystem' }, fiber: { effectiveConfig: { customSkillDirs: ['/skills', 5] } } }],
      })
    })
    const fiber = h.start()
    await eventEnding(h, ' host.state {"locale":"zh","theme":"dark","skillDirs":["/skills"],"agentsHome":"/from/env"}')
    dsh.values.theme = 'light'
    dsh.changed('ui-theme')
    await eventEnding(h, ' host.state {"locale":"zh","theme":"light","skillDirs":["/skills"],"agentsHome":"/from/env"}')
    await fiber.dispose()
  })

  it('does not overwrite the remembered appearance before dsh settings are available', async () => {
    const h = await setup()
    const fiber = h.start()
    await running(h)
    await sleep(200)
    expect(await h.events()).not.toContainEqual(expect.stringContaining('host.state'))
    await fiber.dispose()
  })
})

describe.skipIf(process.platform === 'win32')('model requests from the companion', () => {
  /** 记下每次请求；生成标题时先给一个库里已有的。 */
  function fakeModel(ctx: Context) {
    const systems: string[] = []
    const titles = ['Taken', 'Fresh']
    ctx.provide('agentDefaultModel', { currentSelection: () => ({ provider: 'fake', model: 'fake-1' }) })
    ctx.provide('llm', {
      async* stream(options: Parameters<LlmLike['stream']>[0]): AsyncGenerator<LlmChunk> {
        await Promise.resolve()
        systems.push(options.system ?? '')
        const text = options.purpose === 'promptx-library-metadata' ? JSON.stringify({ title: titles.shift(), tags: ['Tag'] }) : 'better'
        yield { type: 'text-delta', index: 0, text }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
      resolveModelInfo: () => Promise.resolve({ name: 'Fake Model' }),
    })
    return systems
  }

  it('asks the companion whether a generated title is taken', async () => {
    const h = await setup({ suggest: 'some prompt' }, fakeModel)
    const library = join(await tempDir('promptx-host-library-'), 'library')
    await mkdir(library)
    await writeFile(join(library, 'taken.md'), '---\nid: t\ntitle: Taken\ntags: []\nfavorite: false\ncreated: 2026-11-08T00:00:00Z\nupdated: 2026-11-08T00:00:00Z\n---\n\nbody\n')
    const fiber = h.start({ libraryDir: library })
    expect(await eventEnding(h, ' suggest {"title":"Fresh","tags":["Tag"]}')).toBeTruthy()
    await fiber.dispose()
  })

  it('optimizes with the instruction from the companion settings, or the default in the language it reports (F5)', async () => {
    let systems: string[] = []
    const h = await setup({ optimize: 'x', locale: 'zh' }, (ctx) => { systems = fakeModel(ctx) })
    await writeFile(join(h.root, 'settings.json'), serializeSettings({
      config: { ...DEFAULT_APP_CONFIG, optimizeInstruction: 'Only from settings.json' }, dsh: { locale: null, theme: 'system', skillDirs: [], agentsHome: null },
    }))
    const fiber = h.start({ optimizeInstruction: 'Old value in dsh' })
    await waitFor(() => Promise.resolve(systems.length === 1), 'optimize')
    expect(systems[0]).toContain('Only from settings.json')
    await fiber.dispose()

    const other = await setup({ optimize: 'x', locale: 'zh' }, (ctx) => { systems = fakeModel(ctx) })
    const second = other.start()
    await waitFor(() => Promise.resolve(systems.length === 1), 'optimize in Chinese')
    expect(systems[0]).toMatch(/[\u4e00-\u9fff]/)
    await second.dispose()
  })
})
