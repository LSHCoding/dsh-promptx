import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { launcherEntryPath, launcherScriptPath, rootHash, writeLauncherEntry, type LauncherEntryInput } from '../../src/local/launcher-entry.ts'

let home = ''
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'promptx-launcher-'))
})
afterEach(() => {
  rmSync(home, { recursive: true, force: true })
})

/** 默认的数据目录。 */
function input(overrides: Partial<LauncherEntryInput> = {}): LauncherEntryInput {
  const root = join(home, '.dsh', 'promptx')
  mkdirSync(root, { recursive: true })
  return { root, home, executable: '/runtime/Electron', appDir: join(root, 'app', '0.1.10-aaaaaaaaaaaa'), version: '0.1.10', ...overrides }
}

describe('location', () => {
  it('uses ~/Applications only for the default data directory', () => {
    expect(launcherEntryPath(join(home, '.dsh', 'promptx'), home)).toBe(join(home, 'Applications', 'PromptX for dsh.app'))
    const other = join(home, 'dev', 'promptx')
    expect(launcherEntryPath(other, home)).toBe(join(other, 'PromptX for dsh.app'))
    expect(rootHash(other)).toMatch(/^[0-9a-f]{8}$/)
    expect(rootHash(other)).not.toBe(rootHash(join(home, '.dsh', 'promptx')))
  })
})

describe('writeLauncherEntry', () => {
  it('writes a private bundle, leaves it alone while nothing changes, and rewrites it on an update', async () => {
    const i = input()
    const script = launcherScriptPath(i.root, home)
    expect(await writeLauncherEntry(i)).toBe('written')
    if (process.platform !== 'win32') expect(statSync(script).mode & 0o777).toBe(0o700)
    expect(await writeLauncherEntry(i)).toBe('unchanged')
    expect(await writeLauncherEntry({ ...i, appDir: '/new/copy', version: '0.1.11' })).toBe('written')
    expect(readFileSync(script, 'utf8')).toContain('/new/copy')
  })

  it('does not overwrite an app that is not its own', async () => {
    const i = input()
    const plist = join(launcherEntryPath(i.root, home), 'Contents', 'Info.plist')
    mkdirSync(dirname(plist), { recursive: true })
    writeFileSync(plist, '<plist><dict>\n  <key>CFBundleIdentifier</key>\n  <string>com.example.promptx</string></dict></plist>')
    expect(await writeLauncherEntry(i)).toBe('foreign')
    expect(existsSync(launcherScriptPath(i.root, home))).toBe(false)
    expect(readFileSync(plist, 'utf8')).toContain('com.example.promptx')
  })

  it('refuses paths with control characters', async () => {
    await expect(writeLauncherEntry(input({ executable: '/runtime/a\nrm -rf b' }))).rejects.toThrow('control character')
  })

  it.runIf(process.platform !== 'win32')('passes every argument unchanged, whatever characters the paths contain', async () => {
    // 假的 Electron：把收到的参数逐行打出来。
    const nasty = join(home, 'it\'s "a" $HOME `b` & %c% <d> 中文')
    const root = join(nasty, 'promptx')
    mkdirSync(root, { recursive: true })
    const executable = join(nasty, 'Electron')
    writeFileSync(executable, '#!/bin/sh\nfor arg in "$@"; do printf "%s\\n" "$arg"; done\n')
    chmodSync(executable, 0o700)
    await writeLauncherEntry(input({ root, executable, appDir: join(root, 'app') }))
    const run = (...args: string[]): string[] => execFileSync(launcherScriptPath(root, home), args, { encoding: 'utf8' }).trimEnd().split('\n')
    const common = [join(root, 'app'), `--promptx-companion=${root}`, '--promptx-mode=normal']
    expect(run()).toEqual([...common, '--promptx-launch=launcher'])
    expect(run('autostart')).toEqual([...common, '--promptx-launch=autostart'])
  })

  it.runIf(process.platform === 'darwin')('writes an Info.plist macOS can read, without a Dock icon of its own', async () => {
    const i = input()
    await writeLauncherEntry(i)
    const plist = join(launcherEntryPath(i.root, home), 'Contents', 'Info.plist')
    expect(JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', plist], { encoding: 'utf8' }))).toMatchObject({
      CFBundleIdentifier: `dsh-promptx.launcher.${rootHash(i.root)}`,
      CFBundleExecutable: 'promptx',
      CFBundleName: 'PromptX for dsh',
      LSUIElement: true,
    })
  })
})
