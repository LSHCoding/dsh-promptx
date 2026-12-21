import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { companionPaths, parseCompanionArgs } from '../../../src/app/main/args.ts'

const ROOT = resolve('/home/me/.dsh/promptx')

describe('parseCompanionArgs', () => {
  it('reads the data directory, mode and launch source and ignores everything else', () => {
    const argv = ['/runtime/electron', '/app/0.1.10-aaaaaaaaaaaa', `--promptx-companion=${ROOT}`, '--promptx-mode=smoke', '--promptx-launch=launcher', '--no-sandbox', '--original-process-start-time=1']
    expect(parseCompanionArgs(argv)).toEqual({ ok: true, args: { root: ROOT, mode: 'smoke', launch: 'launcher' } })
  })

  it('falls back to normal and host', () => {
    const expected = { ok: true, args: { root: ROOT, mode: 'normal', launch: 'host' } }
    expect(parseCompanionArgs([`--promptx-companion=${ROOT}`])).toEqual(expected)
    expect(parseCompanionArgs([`--promptx-companion=${ROOT}`, '--promptx-mode=E2E', '--promptx-launch='])).toEqual(expected)
  })

  it.each([[[]], [['--promptx-companion']], [['--promptx-companion=']], [['--promptx-companion=relative/promptx']]])('rejects %j', (argv) => {
    expect(parseCompanionArgs(argv)).toMatchObject({ ok: false })
  })
})

describe('companionPaths', () => {
  it('derives every location from the data directory', () => {
    expect(companionPaths(ROOT)).toEqual({
      prefs: join(ROOT, 'prefs.json'),
      logDir: join(ROOT, 'logs'),
      locksDir: join(ROOT, 'locks'),
      appLock: join(ROOT, 'locks', 'app.lock'),
      userData: join(ROOT, 'electron', 'app'),
    })
  })
})
