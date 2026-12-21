import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Config, readConfig } from '../../src/config.ts'
import { DEFAULT_APP_CONFIG, parseAppConfig, readSettings, SettingsStore, settingsPath } from '../../src/settings/store.ts'
import type { HostState } from '../../src/shared/types.ts'
import { canTestPermissions } from '../library/helpers.ts'

let root: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'promptx-settings-'))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

const DSH: HostState = { locale: 'zh', theme: 'dark', skillDirs: ['/a/skills'], agentsHome: '/agents' }

function onDisk(): { version: number; config: Record<string, unknown>; dsh: unknown } {
  return JSON.parse(readFileSync(settingsPath(root), 'utf8')) as ReturnType<typeof onDisk>
}

describe('settings.json (V0.1.10 design-spec 4.5)', () => {
  it('has the same defaults as the dsh Config declaration', () => {
    const { runtimeSource, ...rest } = readConfig((Config as unknown as (value: unknown) => Parameters<typeof readConfig>[0])({}))
    expect(runtimeSource).toBe('auto')
    expect(DEFAULT_APP_CONFIG).toEqual(rest)
  })

  it('uses the defaults without creating a file, and writes changes back whole', () => {
    const store = new SettingsStore(root)
    expect(store.load()).toBe('missing')
    expect(store.config).toEqual(DEFAULT_APP_CONFIG)
    expect(store.dsh).toEqual({ locale: null, theme: 'system', skillDirs: [], agentsHome: null })
    expect(existsSync(settingsPath(root))).toBe(false)
    store.update({ convertYen: false })
    store.setDsh(DSH)
    expect(onDisk()).toEqual({ version: 1, config: { ...DEFAULT_APP_CONFIG, convertYen: false }, dsh: DSH })
    if (process.platform !== 'win32') expect(statSync(settingsPath(root)).mode & 0o777).toBe(0o600)
    const again = new SettingsStore(root)
    expect(again.load()).toBe('ok')
    expect(again.config.convertYen).toBe(false)
    expect(again.dsh).toEqual(DSH)
    expect(readdirSync(root)).toEqual(['settings.json'])
  })

  it('replaces only the broken fields with their defaults', () => {
    writeFileSync(settingsPath(root), JSON.stringify({
      version: 1,
      config: {
        ...DEFAULT_APP_CONFIG, libraryDir: '~/prompts', globalShortcut: 42, confirmDelete: 'no', convertMiddleDot: false,
        shortcutSave: 'not a shortcut', shortcutChat: 'ctrl+k', shortcutClose: ' ', extra: 'dropped',
      },
      dsh: { locale: 'fr', theme: 'dark', skillDirs: ['/a', 3], agentsHome: 1 },
    }))
    const store = new SettingsStore(root)
    expect(store.load()).toBe('ok')
    expect(store.config).toEqual({ ...DEFAULT_APP_CONFIG, libraryDir: '~/prompts', convertMiddleDot: false, shortcutChat: 'Control+K', shortcutClose: '' })
    expect(store.dsh).toEqual({ locale: null, theme: 'dark', skillDirs: ['/a'], agentsHome: null })
    // 只是个别字段坏了：不改名留底。
    store.update({ hideOnBlur: true })
    expect(readdirSync(root)).toEqual(['settings.json'])
  })

  it.each([
    ['is not JSON', '{ "version": 1, "config": '],
    ['is empty', ''],
    ['is not an object', '[]'],
    ['has an unknown version', JSON.stringify({ version: 2, config: { convertYen: false } })],
  ])('uses the defaults when the file %s, and sets it aside only before the first write', (_label, content) => {
    writeFileSync(settingsPath(root), content)
    const store = new SettingsStore(root)
    expect(store.load()).toBe('broken')
    expect(store.config).toEqual(DEFAULT_APP_CONFIG)
    expect(readFileSync(settingsPath(root), 'utf8')).toBe(content)
    expect(readdirSync(root)).toEqual(['settings.json'])
    store.update({ confirmDelete: false })
    expect(readFileSync(`${settingsPath(root)}.bad`, 'utf8')).toBe(content)
    expect(onDisk().config.confirmDelete).toBe(false)
    // 之后的写入不再动留底的那一份。
    store.update({ confirmDelete: true })
    expect(readFileSync(`${settingsPath(root)}.bad`, 'utf8')).toBe(content)
  })

  it('leaves an unusable file alone when only dsh connects, and never overwrites an earlier backup (D1)', () => {
    const file = settingsPath(root)
    for (const [content, backup] of [['first {', '.bad'], ['second {', '.bad-2'], ['third {', '.bad-3']] as const) {
      writeFileSync(file, content)
      const store = new SettingsStore(root)
      expect(store.load()).toBe('broken')
      store.setDsh(DSH)
      expect(store.dsh).toEqual(DSH)
      expect(readFileSync(file, 'utf8')).toBe(content)
      expect(existsSync(`${file}${backup}`)).toBe(false)
      store.update({ convertYen: false })
      expect(readFileSync(`${file}${backup}`, 'utf8')).toBe(content)
      expect(onDisk()).toMatchObject({ config: { convertYen: false }, dsh: DSH })
      // 文件好了之后，dsh 的状态照常写进去。
      store.setDsh({ ...DSH, theme: 'light' })
      expect(onDisk().dsh).toMatchObject({ theme: 'light' })
    }
    expect(readFileSync(`${file}.bad`, 'utf8')).toBe('first {')
  })

  it('refuses to write or move a file that cannot be read (D1)', () => {
    // 目录在哪个平台、什么用户下都读不出来（EISDIR），不靠权限位。
    mkdirSync(settingsPath(root))
    const store = new SettingsStore(root)
    expect(store.load()).toBe('unreadable')
    store.setDsh(DSH)
    expect(store.dsh).toEqual(DSH)
    expect(() => { store.update({ convertYen: false }) }).toThrow(expect.objectContaining({ code: 'promptx/settings/unavailable' }) as Error)
    expect(store.config.convertYen).toBe(true)
    expect(readdirSync(root)).toEqual(['settings.json'])
  })

  it('keeps the previous values when a write fails, and does not rewrite an unchanged dsh state (POSIX)', (ctx) => {
    if (!canTestPermissions) ctx.skip()
    const store = new SettingsStore(root)
    store.load()
    store.setDsh(DSH)
    chmodSync(root, 0o555)
    try {
      expect(() => { store.update({ convertYen: false }) }).toThrow('EACCES')
      expect(store.config.convertYen).toBe(true)
      store.setDsh({ ...DSH })
      expect(() => { store.setDsh({ ...DSH, theme: 'light' }) }).toThrow('EACCES')
      // 写不进去，但这次运行照样跟着 dsh。
      expect(store.dsh.theme).toBe('light')
    } finally {
      chmodSync(root, 0o755)
    }
  })

  it('tells a missing file from a broken one', () => {
    expect(readSettings(root)).toEqual({ state: 'missing' })
    writeFileSync(settingsPath(root), 'x')
    expect(readSettings(root)).toEqual({ state: 'broken' })
  })

  it('parses anything into a complete configuration', () => {
    for (const value of [null, undefined, 'x', [], {}]) expect(parseAppConfig(value)).toEqual(DEFAULT_APP_CONFIG)
  })
})
