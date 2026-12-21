// 首次导入（src/companion/legacy-import.ts）和它读的旧存储单元（src/draft/legacy.ts）：真实的 dsh 存储栈，旧文件手工写好。

import { chmod, mkdir, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import type { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import { afterEach, describe, expect, it } from 'vitest'
import { importLegacyData } from '../../src/companion/legacy-import.ts'
import { readLegacyDraft } from '../../src/draft/legacy.ts'
import { draftPath } from '../../src/paths.ts'
import { readSettings, settingsPath, type StoredSettings } from '../../src/settings/store.ts'
import type { DraftRecord } from '../../src/shared/types.ts'
import { DEFAULT_APP_CONFIG } from '../fixtures/app-config.ts'
import { canTestPermissions, exists, installCrashTraps, snapshotTree, useTempDirs } from '../library/helpers.ts'

installCrashTraps()
const temp = useTempDirs()

const HASH = '0123456789abcdef'
const contexts: Context[] = []

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
})

/** 真实的 dsh 存储栈：存储中心 + JSON 后端（root 是临时目录）+ 领域存储，按各包 README 的组合方式加载。 */
async function facilityAt(root: string): Promise<DomainFacility> {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(Storage)
  await ctx.plugin(StorageJson, { root })
  await ctx.plugin(StorageDomain, { backend: 'json' })
  const facility = ctx.get('storageDomain')
  if (facility === undefined) throw new Error('storageDomain was not provided')
  return facility
}

function record(text: string): DraftRecord {
  return { version: 1, text, selection: { anchor: 1, head: 1 }, binding: null, updatedAt: '2026-12-01T00:00:00.000Z' }
}

function unit(name: string, value: unknown, version = 1): string {
  return `${JSON.stringify({ unit: { name, version }, global: null, tables: { draft: { current: value } } }, null, 2)}\n`
}

const SETTINGS: StoredSettings = {
  config: { ...DEFAULT_APP_CONFIG, libraryDir: '~/prompts', convertYen: false },
  dsh: { locale: 'zh', theme: 'dark', skillDirs: ['/skills'], agentsHome: null },
}

async function setup(files: Record<string, string> = {}) {
  const home = await temp.make()
  const storages = join(home, 'storages')
  const root = join(home, 'promptx')
  await mkdir(storages)
  for (const [name, content] of Object.entries(files)) await writeFile(join(storages, name), content)
  const before = await snapshotTree(storages)
  const logs: string[] = []
  const facility = await facilityAt(storages)
  return {
    storages,
    root,
    before,
    logs,
    run: (options: { signal?: AbortSignal; waitMs?: number } = {}) => importLegacyData({
      ...options, root, facility, profileHash: HASH, settings: () => SETTINGS,
      logger: {
        info: (message: unknown, ...args: unknown[]) => { logs.push(`info ${[message, ...args].join(' ')}`) },
        warn: (message: unknown, ...args: unknown[]) => { logs.push(`warn ${[message, ...args].join(' ')}`) },
      },
    }),
  }
}

describe('importLegacyData (V0.1.10 design-spec 5.4)', () => {
  it('creates the settings and both drafts from this profile and leaves the old files byte for byte', async () => {
    const s = await setup({
      [`promptx_draft_${HASH}.json`]: unit(`promptx_draft_${HASH}`, record('旧草稿')),
      [`promptx_entry_draft_${HASH}.json`]: unit(`promptx_entry_draft_${HASH}`, record('旧条目')),
      'promptx_draft_fedcba9876543210.json': unit('promptx_draft_fedcba9876543210', record('另一个 profile')),
    })
    await s.run()
    expect(readSettings(s.root)).toEqual({ state: 'ok', settings: SETTINGS })
    expect(JSON.parse(await readFile(draftPath(s.root, 'main'), 'utf8'))).toEqual(record('旧草稿'))
    expect(JSON.parse(await readFile(draftPath(s.root, 'entry'), 'utf8'))).toEqual(record('旧条目'))
    expect(await snapshotTree(s.storages)).toEqual(s.before)
    expect(await readdir(join(s.root, 'drafts'))).toEqual(['entry.json', 'main.json'])
    if (process.platform !== 'win32') {
      for (const file of [settingsPath(s.root), draftPath(s.root, 'main')]) expect((await stat(file)).mode & 0o777).toBe(0o600)
    }
    expect(s.logs.join('\n')).not.toContain('草稿')
  })

  it('imports each file only when it is absent, even when the existing one is broken', async () => {
    const s = await setup({
      [`promptx_draft_${HASH}.json`]: unit(`promptx_draft_${HASH}`, record('old')),
      [`promptx_entry_draft_${HASH}.json`]: unit(`promptx_entry_draft_${HASH}`, record('old entry')),
    })
    await mkdir(join(s.root, 'drafts'), { recursive: true })
    await writeFile(settingsPath(s.root), 'broken settings')
    await writeFile(draftPath(s.root, 'main'), 'broken draft')
    await s.run()
    expect(await readFile(settingsPath(s.root), 'utf8')).toBe('broken settings')
    expect(await readFile(draftPath(s.root, 'main'), 'utf8')).toBe('broken draft')
    // 缺的那一份照样导入。
    expect(JSON.parse(await readFile(draftPath(s.root, 'entry'), 'utf8'))).toEqual(record('old entry'))
  })

  it('creates no draft files and no storage files when there is nothing to import', async () => {
    const s = await setup()
    await s.run()
    expect(await exists(join(s.root, 'drafts'))).toBe(false)
    expect(await readdir(s.storages)).toEqual([])
    expect(readSettings(s.root).state).toBe('ok')
    expect(s.logs.filter(line => line.startsWith('warn'))).toEqual([])
  })

  it.each([
    ['malformed JSON', '{ "unit": ', 'malformed-medium'],
    ['a newer version', unit(`promptx_draft_${HASH}`, record('newer'), 2), 'version-mismatch'],
    ['a record that fails the schema', unit(`promptx_draft_${HASH}`, { ...record('x'), text: 5 }), 'invalid-record'],
  ])('skips an old draft with %s, warns with the code only and still imports the rest', async (_label, content, code) => {
    const s = await setup({
      [`promptx_draft_${HASH}.json`]: content,
      [`promptx_entry_draft_${HASH}.json`]: unit(`promptx_entry_draft_${HASH}`, record('entry')),
    })
    await s.run()
    expect(await exists(draftPath(s.root, 'main'))).toBe(false)
    expect(JSON.parse(await readFile(draftPath(s.root, 'entry'), 'utf8'))).toEqual(record('entry'))
    expect(await snapshotTree(s.storages)).toEqual(s.before)
    expect(s.logs.filter(line => line.startsWith('warn'))).toEqual([`warn cannot import the %s of this profile: %s draft ${code}`])
  })

  it('does not throw when the new files cannot be written (POSIX)', async (ctx) => {
    if (!canTestPermissions) ctx.skip()
    const s = await setup({ [`promptx_draft_${HASH}.json`]: unit(`promptx_draft_${HASH}`, record('old')) })
    await mkdir(s.root)
    await chmod(s.root, 0o555)
    try {
      await expect(s.run()).resolves.toBeUndefined()
    } finally {
      await chmod(s.root, 0o755)
    }
    expect(s.logs.filter(line => line.includes('EACCES'))).toHaveLength(2)
    expect(await snapshotTree(s.storages)).toEqual(s.before)
  })
})

describe('an older dsh still running for this profile (D5)', () => {
  /** V0.1.9 的实例锁，持有者是一个活着的进程（测试进程的父进程）。 */
  async function held() {
    const s = await setup({ [`promptx_draft_${HASH}.json`]: unit(`promptx_draft_${HASH}`, record('early')) })
    const lock = join(s.root, 'locks', `instance-${HASH}.lock`)
    await mkdir(join(s.root, 'locks'), { recursive: true })
    await writeFile(lock, `${process.ppid}\n`)
    return { ...s, lock, warnings: () => s.logs.filter(line => line.startsWith('warn')) }
  }
  const imported = async (root: string) => (JSON.parse(await readFile(draftPath(root, 'main'), 'utf8')) as DraftRecord).text

  it('waits until it is gone, so what was typed meanwhile is imported', async () => {
    const s = await held()
    const importing = s.run()
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(await exists(settingsPath(s.root))).toBe(false)
    await writeFile(join(s.storages, `promptx_draft_${HASH}.json`), unit(`promptx_draft_${HASH}`, record('typed later')))
    await rm(s.lock)
    await importing
    expect(await imported(s.root)).toBe('typed later')
    expect(s.warnings()).toEqual([])
  })

  it('imports anyway with a warning when it stays, and does not wait for a stale lock', async () => {
    const s = await held()
    await s.run({ waitMs: 50 })
    expect(await imported(s.root)).toBe('early')
    expect(s.warnings()).toHaveLength(1)

    const stale = await held()
    const old = new Date(Date.now() - 61_000)
    await utimes(stale.lock, old, old)
    await stale.run({ waitMs: 60_000 })
    expect(await imported(stale.root)).toBe('early')
    expect(stale.warnings()).toEqual([])
  })

  it('stops waiting without importing when aborted, and does not wait when there is nothing to import', async () => {
    const s = await held()
    const controller = new AbortController()
    const importing = s.run({ signal: controller.signal })
    setTimeout(() => { controller.abort() }, 50)
    await importing
    expect(await exists(settingsPath(s.root))).toBe(false)

    await mkdir(join(s.root, 'drafts'))
    for (const file of [settingsPath(s.root), draftPath(s.root, 'main'), draftPath(s.root, 'entry')]) await writeFile(file, 'x')
    await s.run({ waitMs: 60_000 })
    expect(s.logs.filter(line => line.includes('waiting'))).toHaveLength(1)
  })
})

describe('readLegacyDraft', () => {
  it('closes the unit, so it can be read again and by another profile', async () => {
    const root = await temp.make()
    await writeFile(join(root, `promptx_draft_${HASH}.json`), unit(`promptx_draft_${HASH}`, record('first')))
    const facility = await facilityAt(root)
    expect(await readLegacyDraft(facility, HASH, 'main')).toEqual(record('first'))
    expect(await readLegacyDraft(facility, HASH, 'main')).toEqual(record('first'))
    expect(await readLegacyDraft(facility, 'none', 'main')).toBeNull()
  })
})
