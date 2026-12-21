// 小程序构建的版本和构建号（scripts/build-app.mjs 写的 lib/app/build.json）。Host 用它决定要不要更新正在运行的小程序，
// 小程序在认证回复里报告自己的。

import { readFileSync } from 'node:fs'
import { join } from 'node:path'

export interface AppBuild {
  version: string
  /** 其余文件的 SHA-256 前 12 位：区分同一个版本号的不同构建。 */
  build: string
}

/** 读小程序目录里的 build.json。两个值会拼成安装副本的目录名，格式不对时抛错。 */
export function readAppBuild(appDir: string): AppBuild {
  const raw: unknown = JSON.parse(readFileSync(join(appDir, 'build.json'), 'utf8'))
  const { version, build } = (raw ?? {}) as Record<string, unknown>
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+[0-9A-Za-z.+-]*$/.test(version) || typeof build !== 'string' || !/^[0-9a-f]{12}$/.test(build)) {
    throw new Error('build.json is not valid')
  }
  return { version, build }
}

/** 按 SemVer 比较版本号：a 更新返回正数，更旧返回负数，相同返回 0。预发布版低于同号的正式版。 */
export function compareVersions(a: string, b: string): number {
  const left = parse(a)
  const right = parse(b)
  for (let i = 0; i < 3; i++) {
    const diff = (left.core[i] ?? 0) - (right.core[i] ?? 0)
    if (diff !== 0) return diff
  }
  if (left.pre === right.pre) return 0
  if (left.pre === '') return 1
  if (right.pre === '') return -1
  return left.pre.localeCompare(right.pre, 'en', { numeric: true })
}

function parse(version: string): { core: number[]; pre: string } {
  const [main = '', ...pre] = (version.split('+')[0] ?? '').split('-')
  return { core: main.split('.').map(Number), pre: pre.join('-') }
}
