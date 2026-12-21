// 小程序的安装副本（V0.1.10 design-spec 5.2）。小程序常驻，不能直接从插件包目录运行：升级、卸载插件时那个目录会被替换或删除。
// 所以 Host 把 lib/app 复制到 `<root>/app/<版本>-<构建号>/`，小程序和启动入口都从副本运行。
// 多个 dsh 可能同时安装：各自复制到自己的临时目录再改名，后到的发现已经有了就用现成的。

import { cp, mkdir, readdir, rename, rm, stat } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { basename, join } from 'node:path'

import { compareVersions, readAppBuild, type AppBuild } from '../local/app-build.ts'
import { errorDetail } from '../local/process-utils.ts'
import type { HostLogger } from '../services.ts'

/** 目录名 `<版本>-<构建号>`。版本里可能有 `-`（预发布），所以从末尾取构建号。 */
const COPY_DIR = /^(.+)-[0-9a-f]{12}$/
const STAGING_PREFIX = 'staging-'
/** 临时目录放了这么久还在，说明那次复制中途退出了；更新的可能是另一个 dsh 正在复制。 */
const STAGING_STALE_MS = 10 * 60_000

export interface AppInstall {
  /** 安装副本的绝对路径。 */
  dir: string
  build: AppBuild
  /** 没有装着更高版本的副本。为 false 时不改写启动入口，免得把它改回旧版本（design-spec 5.3）。 */
  newest: boolean
}

/** 确保插件包里的小程序（source，即 lib/app）在 appRoot 下有副本。 */
export async function installApp(source: string, appRoot: string): Promise<AppInstall> {
  const build = readAppBuild(source)
  const dir = join(appRoot, `${build.version}-${build.build}`)
  if (!(await exists(dir))) {
    await mkdir(appRoot, { recursive: true, mode: 0o700 })
    const staging = join(appRoot, `${STAGING_PREFIX}${randomBytes(6).toString('hex')}`)
    try {
      // dereference：插件可能以符号链接安装，副本里放真实内容。
      await cp(source, staging, { recursive: true, dereference: true })
      await rename(staging, dir)
    } catch (error) {
      await rm(staging, { recursive: true, force: true })
      // 改名失败可能是另一个 dsh 刚好装好了同一份。
      if (!(await exists(dir))) throw error
    }
  }
  const newest = (await installedCopies(appRoot)).every(copy => compareVersions(copy.version, build.version) <= 0)
  return { dir, build, newest }
}

/** 连上小程序之后清理旧副本：保留 keep（自己的、正在运行的）和版本号最高的，其余删除。失败只记日志。 */
export async function removeOldCopies(appRoot: string, keep: readonly string[], logger: Pick<HostLogger, 'debug' | 'warn'>): Promise<void> {
  try {
    // 只比较目录名：小程序报告的路径可能是解析过符号链接的写法。
    const kept = new Set(keep.map(dir => basename(dir)))
    const copies = await installedCopies(appRoot)
    const highest = copies.reduce((best, copy) => (compareVersions(copy.version, best) > 0 ? copy.version : best), '0.0.0')
    // 版本号最高的已经有一份留着时，同版本的其他构建（本地反复重新构建留下的）不用再留。
    const highestKept = copies.some(copy => copy.version === highest && kept.has(copy.name))
    const old = copies.filter(copy => !kept.has(copy.name) && (copy.version !== highest || highestKept)).map(copy => copy.name)
    for (const name of await readdir(appRoot)) {
      if (name.startsWith(STAGING_PREFIX) && Date.now() - (await stat(join(appRoot, name))).mtimeMs > STAGING_STALE_MS) old.push(name)
    }
    for (const name of old) {
      await rm(join(appRoot, name), { recursive: true, force: true })
      logger.debug('removed the old companion copy %s', name)
    }
  } catch (error) {
    logger.warn('cannot remove old companion copies: %s', errorDetail(error))
  }
}

async function installedCopies(appRoot: string): Promise<Array<{ name: string; version: string }>> {
  return (await readdir(appRoot)).flatMap((name) => {
    const version = COPY_DIR.exec(name)?.[1]
    return version === undefined ? [] : [{ name, version }]
  })
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}
