import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { isAutostartEnabled, launchAgentPath, setAutostart } from '../../../src/app/main/autostart.ts'
import { launcherScriptPath, rootHash } from '../../../src/local/launcher-entry.ts'
import { useTempDir } from './helpers.ts'

const home = useTempDir('autostart')

/** 名字里带上 XML 要转义的字符。 */
function options(withLauncher = true): { root: string; home: string } {
  const root = join(home(), 'a & b <c>', 'promptx')
  const script = launcherScriptPath(root, home())
  mkdirSync(withLauncher ? dirname(script) : root, { recursive: true })
  if (withLauncher) writeFileSync(script, '#!/bin/sh\n')
  return { root, home: home() }
}

// 只有 macOS 有开机自启；Windows 的目录名里也不能有 < 和 >。
describe.skipIf(process.platform === 'win32')('autostart', () => {
  it('is on exactly while the LaunchAgent exists', () => {
    const o = options()
    const file = join(home(), 'Library', 'LaunchAgents', `dsh-promptx.${rootHash(o.root)}.plist`)
    expect(launchAgentPath(o)).toBe(file)
    expect(isAutostartEnabled(o)).toBe(false)
    setAutostart(true, o)
    setAutostart(true, o)
    expect(isAutostartEnabled(o)).toBe(true)
    setAutostart(false, o)
    setAutostart(false, o)
    expect(existsSync(file)).toBe(false)
  })

  it('refuses to turn on without a launcher entry to run', () => {
    const o = options(false)
    expect(() => {
      setAutostart(true, o)
    }).toThrow('the launcher entry is missing')
    expect(isAutostartEnabled(o)).toBe(false)
  })

  it.runIf(process.platform === 'darwin')('writes a plist that runs the launcher script with "autostart" at login', () => {
    const o = options()
    setAutostart(true, o)
    const plist = JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', launchAgentPath(o)], { encoding: 'utf8' })) as unknown
    expect(plist).toEqual({
      Label: `dsh-promptx.${rootHash(o.root)}`,
      ProgramArguments: [launcherScriptPath(o.root, o.home), 'autostart'],
      RunAtLoad: true,
      ProcessType: 'Interactive',
    })
    expect(readFileSync(launchAgentPath(o), 'utf8')).not.toContain('a & b')
  })
})
