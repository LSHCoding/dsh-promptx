// 库目录的位置规则和默认全局快捷键。小程序和 Host 都用，所以不 import schemastery（dsh 的 Config 声明在 config.ts）。

import { homedir } from 'node:os'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { expandHome } from '../paths.ts'
import { defaultShortcut } from '../shared/accelerator.ts'
import type { ConfigFieldError } from '../shared/types.ts'

/** 默认全局快捷键：macOS ⌃P，其他平台 Ctrl+Alt+P（需求 Q7）。Host 和小程序在同一台电脑上，按本进程的平台决定。 */
export const DEFAULT_SHORTCUT = defaultShortcut(process.platform)

export interface LibraryLocationContext {
  dshHome: string
  defaultLibrary: string
  home?: string
  platform?: string
}

/** 绝对路径，或以 `~`、`~/`、`~\` 开头（配置页和 Host 认同一条规则）。 */
function isAbsoluteOrHome(trimmed: string): boolean {
  return trimmed === '~' || trimmed.startsWith('~/') || trimmed.startsWith('~\\') || isAbsolute(trimmed)
}

/**
 * 配置值 → 库目录的绝对路径。空串用默认目录。
 * 既不是绝对路径、也不以 `~` 开头的值（只能是手改设置文件写进去的）原样返回、不解析：按本进程的当前目录解析，
 * 库服务就看不出它是相对路径，会在不相干的目录（小程序的数据目录，或 `/`）扫描、建库。
 * 原样交给库服务，由它报 library-dir-relative（审查 H5）。
 */
export function resolveLibraryDir(value: string, ctx: LibraryLocationContext): string {
  const trimmed = value.trim()
  if (trimmed === '') return ctx.defaultLibrary
  if (!isAbsoluteOrHome(trimmed)) return trimmed
  return resolve(expandHome(trimmed, ctx.home ?? homedir()))
}

/**
 * 库目录的位置限制（需求 L-01、S-01、7.10；design-spec 7.4）。返回 null 表示可以用。
 * - 必须是绝对路径或以 ~ 开头；
 * - 不能是 dsh 数据目录本身，也不能落在 dsh 数据目录里除 promptx/library 以外的位置；
 * - 路径中不能出现 .dsh/skills、.agents/skills（dsh 会把这些目录里带 front matter 的 .md 当作技能）。
 */
export function checkLibraryDir(value: string, ctx: LibraryLocationContext): ConfigFieldError | null {
  const trimmed = value.trim()
  if (trimmed === '') return null
  if (!isAbsoluteOrHome(trimmed)) return 'library-dir-relative'
  const target = resolveLibraryDir(trimmed, ctx)
  const platform = ctx.platform ?? process.platform
  // macOS、Windows 默认的文件系统不区分大小写，比较时统一小写。
  const fold = (p: string) => (platform === 'darwin' || platform === 'win32' ? p.toLowerCase() : p)
  const segments = fold(target).split(/[\\/]+/)
  for (let i = 0; i + 1 < segments.length; i++) {
    if ((segments[i] === '.dsh' || segments[i] === '.agents') && segments[i + 1] === 'skills') return 'library-dir-skills'
  }
  const dshHome = resolve(ctx.dshHome)
  if (isInsideOrEqual(fold(target), fold(dshHome))) {
    if (!isInsideOrEqual(fold(target), fold(resolve(ctx.defaultLibrary)))) return 'library-dir-reserved'
  }
  return null
}

function isInsideOrEqual(child: string, parent: string): boolean {
  const rel = relative(parent, child)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel) && !rel.startsWith(`..${sep}`))
}
