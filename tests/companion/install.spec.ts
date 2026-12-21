import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { installApp, removeOldCopies } from '../../src/companion/install.ts'
import { failOnProcessProblems } from './process-traps.ts'

failOnProcessProblems()

let dir = ''
let appRoot = ''
const LOGGER = { debug: () => {}, warn: () => {} }

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'promptx-install-'))
  appRoot = join(dir, 'root', 'app')
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

/** 造一个 lib/app：几个文件加 build.json。 */
async function source(version: string, build: string): Promise<string> {
  const app = join(dir, `lib-${version}-${build}`)
  await mkdir(join(app, 'renderer'), { recursive: true })
  await writeFile(join(app, 'main.cjs'), `// ${version} ${build}`)
  await writeFile(join(app, 'renderer', 'index.html'), '<html></html>')
  await writeFile(join(app, 'build.json'), JSON.stringify({ version, build }))
  return app
}

describe('installApp', () => {
  it('copies the app once and reuses the copy', async () => {
    const app = await source('0.1.10', 'aaaaaaaaaaaa')
    const installed = await installApp(app, appRoot)
    expect(installed).toEqual({ dir: join(appRoot, '0.1.10-aaaaaaaaaaaa'), build: { version: '0.1.10', build: 'aaaaaaaaaaaa' }, newest: true })
    expect(await readFile(join(installed.dir, 'renderer', 'index.html'), 'utf8')).toBe('<html></html>')
    await writeFile(join(installed.dir, 'marker'), '')
    await installApp(app, appRoot)
    expect(await readdir(installed.dir)).toContain('marker')
    expect(await readdir(appRoot)).toEqual(['0.1.10-aaaaaaaaaaaa'])
  })

  it('survives several dsh processes installing the same copy at once', async () => {
    const app = await source('0.1.10', 'aaaaaaaaaaaa')
    const results = await Promise.all(Array.from({ length: 5 }, () => installApp(app, appRoot)))
    expect(new Set(results.map(result => result.dir)).size).toBe(1)
    expect(await readdir(appRoot)).toEqual(['0.1.10-aaaaaaaaaaaa'])
  })

  it('tells when a higher version is already installed', async () => {
    await installApp(await source('0.1.10', 'aaaaaaaaaaaa'), appRoot)
    expect((await installApp(await source('0.1.9', 'bbbbbbbbbbbb'), appRoot)).newest).toBe(false)
    expect((await installApp(await source('0.1.10', 'cccccccccccc'), appRoot)).newest).toBe(true)
  })

  it('fails and leaves nothing behind when the plugin package is incomplete', async () => {
    const app = await source('0.1.10', 'aaaaaaaaaaaa')
    await rm(join(app, 'build.json'))
    await expect(installApp(app, appRoot)).rejects.toThrow('ENOENT')
    await writeFile(join(app, 'build.json'), JSON.stringify({ version: '../../x', build: 'aaaaaaaaaaaa' }))
    await expect(installApp(app, appRoot)).rejects.toThrow('build.json is not valid')
    await expect(readdir(appRoot)).rejects.toThrow('ENOENT')
  })
})

describe('removeOldCopies', () => {
  it('keeps its own copy, the running one and the highest version', async () => {
    const names = ['0.1.8-aaaaaaaaaaaa', '0.1.9-aaaaaaaaaaaa', '0.1.10-aaaaaaaaaaaa', '0.1.10-bbbbbbbbbbbb', '0.2.0-aaaaaaaaaaaa', 'staging-new', 'staging-old', 'other']
    for (const name of names) await mkdir(join(appRoot, name), { recursive: true })
    const old = new Date(Date.now() - 60 * 60_000)
    await utimes(join(appRoot, 'staging-old'), old, old)
    // 小程序报告的路径可能是另一种写法，只看目录名。
    await removeOldCopies(appRoot, [join(appRoot, '0.1.10-aaaaaaaaaaaa'), '/private/elsewhere/0.1.9-aaaaaaaaaaaa'], LOGGER)
    expect((await readdir(appRoot)).sort()).toEqual(['0.1.10-aaaaaaaaaaaa', '0.1.9-aaaaaaaaaaaa', '0.2.0-aaaaaaaaaaaa', 'other', 'staging-new'])
    // 自己就是最高的版本：同版本的旧构建不留。
    await mkdir(join(appRoot, '0.2.0-bbbbbbbbbbbb'))
    await removeOldCopies(appRoot, [join(appRoot, '0.2.0-bbbbbbbbbbbb')], LOGGER)
    expect((await readdir(appRoot)).filter(name => name.startsWith('0.')).sort()).toEqual(['0.2.0-bbbbbbbbbbbb'])
  })

  it('only logs when it cannot clean up', async () => {
    const warnings: unknown[] = []
    await removeOldCopies(join(dir, 'missing'), [], { ...LOGGER, warn: (...args: unknown[]) => warnings.push(args) })
    expect(warnings).toHaveLength(1)
  })
})

describe('scripts/build-app.mjs', () => {
  it('writes a build number that depends only on the other files', async () => {
    // 在一份只有需要的东西的假仓库里跑真正的脚本。
    const repo = join(dir, 'repo')
    await mkdir(join(repo, 'scripts'), { recursive: true })
    await writeFile(join(repo, 'package.json'), JSON.stringify({ version: '1.2.3', type: 'module' }))
    await writeFile(join(repo, 'scripts', 'build-app.mjs'), await readFile(new URL('../../scripts/build-app.mjs', import.meta.url)))
    for (const [path, content] of [
      ['lib/app/main.cjs', 'main'], ['lib/app/preload.cjs', 'require("electron")'], ['lib/app/renderer/renderer.js', 'r'],
      ['src/app/renderer/index.html', 'html'], ['src/app/renderer/styles/app.css', 'css'], ['assets/tray/icon.png', 'png'],
    ] as const) {
      await mkdir(join(repo, path, '..'), { recursive: true })
      await writeFile(join(repo, path), content)
    }
    const build = async (): Promise<{ version: string; build: string }> => {
      execFileSync(process.execPath, [join(repo, 'scripts', 'build-app.mjs')], { stdio: 'pipe' })
      return JSON.parse(await readFile(join(repo, 'lib', 'app', 'build.json'), 'utf8')) as { version: string; build: string }
    }
    const first = await build()
    expect(first).toEqual({ version: '1.2.3', build: expect.stringMatching(/^[0-9a-f]{12}$/) as string })
    expect(await build()).toEqual(first)
    await writeFile(join(repo, 'lib', 'app', 'main.cjs'), 'changed')
    expect((await build()).build).not.toBe(first.build)
  })
})
