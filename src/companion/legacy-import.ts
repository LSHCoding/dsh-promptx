// 首次导入（V0.1.10 design-spec 5.4）：把本 profile 原来存在 dsh 里的设置和两份草稿搬到小程序自己的文件里。
// 在启动小程序之前、确认没有小程序在运行时执行。三个文件各自只在不存在时创建，旧数据不动。
// V0.1.9 的 dsh 还开着同一个 profile 时，它还会继续写旧草稿：先等它退出，免得导入的是旧内容、之后也不再导入。
// 任何一份失败都只记警告：旧草稿读不出来时旧文件仍在原处，不能因此让小程序起不来。

import type { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { lstat, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { readLegacyDraft } from '../draft/legacy.ts'
import { readDiscovery } from '../local/discovery.ts'
import { createPrivateFile } from '../local/private-file.ts'
import { errnoCode, parsePid, pidAlive } from '../local/process-utils.ts'
import { draftPath } from '../paths.ts'
import type { HostLogger } from '../services.ts'
import { serializeSettings, settingsPath, type StoredSettings } from '../settings/store.ts'

/** 最多等旧的 dsh 这么久。 */
const OLD_HOST_WAIT_MS = 10_000
const OLD_HOST_POLL_MS = 250
/** V0.1.9 每 15 秒刷新一次实例锁的修改时间，超过这么久没刷新就是残留的。 */
const OLD_LOCK_STALE_MS = 60_000

export interface LegacyImportOptions {
  /** `<dsh 数据目录>/promptx` */
  root: string
  facility: Pick<DomainFacility, 'open'>
  profileHash: string
  /** 旧 Config 里的值，加上现在的 dsh 状态。 */
  settings: () => StoredSettings
  logger: Pick<HostLogger, 'info' | 'warn'>
  /** 中止时不再等，也不导入。 */
  signal?: AbortSignal
  /** 测试时调小。 */
  waitMs?: number
}

/** 不抛错。 */
export async function importLegacyData(options: LegacyImportOptions): Promise<void> {
  const { root, facility, profileHash, logger } = options
  const draft = (scope: 'main' | 'entry') => async () => {
    const record = await readLegacyDraft(facility, profileHash, scope)
    return record === null ? null : `${JSON.stringify(record)}\n`
  }
  const items: Array<[label: string, file: string, read: () => Promise<string | null>]> = [
    ['settings', settingsPath(root), () => Promise.resolve(serializeSettings(options.settings()))],
    ['draft', draftPath(root, 'main'), draft('main')],
    ['entry draft', draftPath(root, 'entry'), draft('entry')],
  ]
  const missing = await Promise.all(items.map(([, file]) => isMissing(file).catch(() => false)))
  if (missing.includes(true) && !(await waitForOldHost(options))) return
  for (const [label, file, read] of items) {
    try {
      if (!(await isMissing(file))) continue
      const content = await read()
      if (content === null) continue
      await createPrivateFile(file, content)
      logger.info('imported the %s of this profile', label)
    } catch (error) {
      const code = errnoCode(error) ?? 'unknown'
      // 另一个 dsh 刚好也在导入，用它的。
      if (code !== 'EEXIST') logger.warn('cannot import the %s of this profile: %s', label, code)
    }
  }
}

/** 返回 false 时不要导入：被中止了，或者等的时候小程序已经由另一个 dsh 启动，这些文件归它写了。 */
async function waitForOldHost({ root, profileHash, logger, signal, waitMs = OLD_HOST_WAIT_MS }: LegacyImportOptions): Promise<boolean> {
  const lock = join(root, 'locks', `instance-${profileHash}.lock`)
  if (!(await isHeld(lock))) return true
  logger.info('an older dsh-promptx is still running for this profile; waiting for it before importing')
  const deadline = performance.now() + waitMs
  do {
    if (performance.now() >= deadline) {
      logger.warn('an older dsh-promptx is still running for this profile; what is typed there from now on is not imported')
      break
    }
    try {
      await delay(OLD_HOST_POLL_MS, undefined, { signal })
    } catch {
      return false
    }
  } while (await isHeld(lock))
  const running = readDiscovery(root)
  return running === null || !pidAlive(running.pid)
}

/** V0.1.9 的实例锁有没有被持有：进程活着，并且心跳是新的（进程号可能被复用）。 */
async function isHeld(lock: string): Promise<boolean> {
  try {
    const pid = parsePid(await readFile(lock, 'utf8'))
    return pid !== null && pidAlive(pid) && Date.now() - (await stat(lock)).mtimeMs < OLD_LOCK_STALE_MS
  } catch {
    return false
  }
}

async function isMissing(file: string): Promise<boolean> {
  try {
    await lstat(file)
    return false
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') return true
    throw error
  }
}
