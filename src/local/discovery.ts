// `<root>/run/` 里的发现文件和口令：格式、读取和校验（V0.1.10 design-spec 1、3）。
// 小程序先写口令、开好端点，最后才写发现文件：读到发现文件时口令一定是同一次启动的。

import { readFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join } from 'node:path'

import { isSecret } from './auth.ts'

export interface RunFiles {
  dir: string
  discovery: string
  token: string
}

export function runFiles(root: string): RunFiles {
  const dir = join(root, 'run')
  return { dir, discovery: join(dir, 'companion.json'), token: join(dir, 'token') }
}

/** 发现文件的内容。端点名每次启动都不同，也用来认出「是不是同一次启动」。 */
export interface Discovery {
  version: 1
  pid: number
  endpoint: string
}

const BACKSLASH = String.fromCharCode(92)
/** Windows 命名管道的前缀 `\\.\pipe\promptx-`。用 fromCharCode 拼出来，免得源码里的反斜杠转义在工具链里被改写。 */
export const PIPE_PREFIX = `${BACKSLASH}${BACKSLASH}.${BACKSLASH}pipe${BACKSLASH}promptx-`
/** Unix 域套接字路径的上限（字节）：macOS 的 sockaddr_un 只有 104 字节，含结尾的 0，留出余量。 */
export const MAX_SOCKET_PATH_BYTES = 100
/** 路径超长时 mkdtemp 用的目录名前缀，后面补 6 个字母数字。 */
export const TEMP_DIR_PREFIX = 'promptx-'

const HEX_32 = /^[0-9a-f]{32}$/
const RUN_SOCKET = /^s-[0-9a-f]{32}\.sock$/
const TEMP_DIR = /^promptx-[A-Za-z0-9]{6}$/

/**
 * 端点是否符合本平台的格式。`run/s-<r>.sock` 只看最后两级：另一个 dsh 可能用解析过符号链接的写法指同一个数据目录，
 * 卡得太死会把正在运行的小程序当成不存在。真正挡冒充的是双向认证。
 */
export function isValidEndpoint(endpoint: unknown, platform: string = process.platform): endpoint is string {
  if (typeof endpoint !== 'string' || endpoint.includes('\0')) return false
  if (platform === 'win32') return endpoint.startsWith(PIPE_PREFIX) && HEX_32.test(endpoint.slice(PIPE_PREFIX.length))
  if (!isAbsolute(endpoint) || Buffer.byteLength(endpoint) > MAX_SOCKET_PATH_BYTES) return false
  const parent = basename(dirname(endpoint))
  return RUN_SOCKET.test(basename(endpoint)) ? parent === 'run' : isTempEndpoint(endpoint)
}

/** 端点在路径超长时另建的临时目录里：清理时连目录一起删。 */
export function isTempEndpoint(endpoint: string): boolean {
  return basename(endpoint) === 's.sock' && TEMP_DIR.test(basename(dirname(endpoint)))
}

/** 读并校验发现文件；没有、读不出来或不合格时返回 null（当作没有小程序在运行）。多出来的字段忽略，以后可以加。 */
export function readDiscovery(root: string, platform: string = process.platform): Discovery | null {
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(runFiles(root).discovery, 'utf8'))
  } catch {
    return null
  }
  if (typeof raw !== 'object' || raw === null) return null
  const { version, pid, endpoint } = raw as Record<string, unknown>
  // pid 之后会用来结束进程：0 和负数对 kill 有特殊含义，1 是 init。
  if (version !== 1 || typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 1) return null
  return isValidEndpoint(endpoint, platform) ? { version, pid, endpoint } : null
}

/** 读口令；没有或格式不对时返回 null。 */
export function readToken(root: string): string | null {
  try {
    const token = readFileSync(runFiles(root).token, 'utf8').trim()
    return isSecret(token) ? token : null
  } catch {
    return null
  }
}
