// 同一个数据目录只允许一个小程序（V0.1.10 design-spec 4.2）。两个小程序同时写同一份草稿和设置会互相覆盖（产品红线 1），
// 所以拿不到锁的那个直接退出。先取 Electron 的单实例锁，再取这里的锁文件：几乎同时启动的两个 Electron 在 macOS 上
// 可能都拿到 Electron 的锁（dsh-todo 审查 #40）。
//
// 锁文件是 `<dsh>/promptx/locks/app.lock`，用 `wx` 独占创建并写入 pid。已存在时读出 pid：
// 进程已不在（`process.kill(pid, 0)` 抛 ESRCH）才接管；存活（包括 EPERM：进程在但属于别的用户）就视为被占用。
// 接管的做法照 @deepseek-ai/dsh-atomic-write 的 withFileLock：读到同一份记录的接管者先抢一个以记录命名的认领文件，
// 拿到认领后再核对一次锁还是那份记录、持有者仍然不在，才删。这样两个接管者不会把对方刚建好的新锁当成旧锁删掉。
//
// 记录里正好是本进程自己的 pid 时，「pid 还活着」说明不了被谁占用：可能是本进程已经持有，
// 也可能是上一个恰好用过同一个 pid 的小程序崩溃后留下的（重启电脑后登录项拿到相同 pid 并不罕见）。后一种按存活处理的话，
// 小程序会一直起不来。所以本进程持有的锁另外记在进程级的登记表里：
// 记录是本进程的 pid、登记表里却没有，就是上一个进程留下的，按持有者已不在接管。
//
// 心跳（审查 F2）：只看 pid 还不够。小程序没走清理就退出（断电、强制退出、崩溃）后，记录里的 pid 可能已经被一个无关的进程复用，
// 「pid 还活着」会让小程序一直起不来。所以持有者每 15 秒刷新一次锁文件的修改时间；pid 活着、修改时间却旧于 60 秒时
// 先记下怀疑，按本进程的单调时钟再等 45 秒，修改时间一直没变才接管。单调时钟在系统睡眠期间不走，电脑刚醒时持有者的心跳
// 会先补上，不会被误判。持有者刷新时发现记录已经不是自己（被接管了），由调用方让出。

import { createHash } from 'node:crypto'
import { readFileSync, rmSync } from 'node:fs'
import { lstat, mkdir, open, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { setTimeout as delay } from 'node:timers/promises'

import { errnoCode, parsePid, pidAlive } from '../../local/process-utils.ts'
import { PromptxError } from '../../shared/errors.ts'
import type { CompanionLogger } from './logger.ts'
import { runTask } from './tasks.ts'

export interface HeldInstanceLock {
  acquired: true
  /** 心跳：刷新锁文件的修改时间。锁文件已经不是自己的（被接管或被删掉）时返回 false，调用方应当让出。 */
  refresh(): Promise<boolean>
  release(): Promise<void>
}

export type InstanceLockResult = HeldInstanceLock | { acquired: false; holderPid: number }

/** 时钟，测试时替换。 */
export interface LockClock {
  /** 墙上时钟（毫秒），和锁文件的修改时间比较。 */
  now: () => number
  /** 单调时钟（毫秒），系统睡眠期间不走。 */
  monotonic: () => number
}

const SYSTEM_CLOCK: LockClock = { now: () => Date.now(), monotonic: () => performance.now() }

/** 持有者刷新心跳的间隔。 */
export const HEARTBEAT_MS = 15_000
/** 修改时间旧于这么久，才开始怀疑持有者已经不在。 */
export const STALE_MS = 60_000
/** 开始怀疑之后再观察这么久（单调时钟），修改时间一直没变才接管。 */
export const CONFIRM_MS = 45_000

/** 抢锁的轮数上限：每一轮要么抢到、要么确认被占用、要么清掉一个不在了的持有者，正常两三轮就结束。 */
const MAX_ROUNDS = 50
/** 持有者用 `wx` 建好文件、还没写入 pid 的一瞬间会读到空内容：隔这么久再读。 */
const RECORD_RETRY_MS = 20
/** 连续读到这么多次不完整的记录，就当持有者写到一半退出了。 */
const RECORD_RETRY_LIMIT = 10
/** 认领文件放了这么久还在，说明认领者中途退出了，可以清掉（认领者的进程已经不在时不用等）。 */
const CLAIM_STALE_MS = 10_000

/** 本进程持有（或正在取得）的实例锁路径。 */
const heldLocks = new Set<string>()

/** 正在怀疑的锁：路径 → 第一次看到修改时间过旧时的记录内容、修改时间和单调时钟读数。重试时据此确认。 */
const suspicions = new Map<string, { record: string; mtimeMs: number; since: number }>()

/**
 * 取得实例锁。pid 默认是本进程；测试可以传别的值模拟另一个进程。
 * 返回 `acquired: false` 时 holderPid 是持有者的 pid。调用方隔一会儿再试：持有者退出、或者心跳停了足够久，重试时就能拿到。
 */
export async function acquireInstanceLock(
  path: string,
  pid: number = process.pid,
  clock: LockClock = SYSTEM_CLOCK,
  confirmMs: number = CONFIRM_MS,
): Promise<InstanceLockResult> {
  const own = pid === process.pid
  const key = resolve(path)
  if (own) {
    // 同步占位：本进程里同时来的第二个调用直接看到「已被本进程持有」，不用去和自己抢文件。
    if (heldLocks.has(key)) return { acquired: false, holderPid: pid }
    heldLocks.add(key)
  }
  let result: InstanceLockResult
  try {
    result = await acquireFile(path, pid, own, clock, confirmMs)
  } catch (error) {
    if (own) heldLocks.delete(key)
    throw error
  }
  if (!result.acquired) {
    if (own) heldLocks.delete(key)
    return result
  }
  suspicions.delete(key)
  const file = result
  return {
    acquired: true,
    refresh: () => file.refresh(),
    release: async () => {
      try {
        await file.release()
      } finally {
        if (own) heldLocks.delete(key)
      }
    },
  }
}

async function acquireFile(path: string, pid: number, own: boolean, clock: LockClock, confirmMs: number): Promise<InstanceLockResult> {
  await mkdir(dirname(path), { recursive: true })
  let incomplete = 0
  for (let round = 0; round < MAX_ROUNDS; round++) {
    if (await tryCreate(path, pid)) return { acquired: true, refresh: refresher(path, pid, clock), release: releaser(path, pid) }
    const record = await readRecord(path)
    if (record === undefined) continue // 锁刚被释放：再抢一次
    const holder = parsePid(record)
    let stillStale: () => Promise<boolean>
    if (holder === null) {
      incomplete += 1
      if (incomplete < RECORD_RETRY_LIMIT) {
        await delay(RECORD_RETRY_MS)
        continue
      }
      stillStale = () => Promise.resolve(parsePid(record) === null)
    } else if (abandoned(holder, own)) {
      stillStale = () => Promise.resolve(abandoned(holder, own))
    } else {
      const mtimeMs = await confirmedStale(path, record, clock, confirmMs)
      if (mtimeMs === null) return { acquired: false, holderPid: holder }
      // 接管前再核对一次修改时间：持有者恰好在这之间补上了心跳，就不能删。
      stillStale = async () => (await mtimeOf(path)) === mtimeMs
    }
    await takeOver(path, record, stillStale)
  }
  throw new PromptxError('promptx/internal', 'instance lock contention did not settle')
}

/**
 * 持有者的 pid 活着时，按心跳判断它是不是早已不在、pid 被别的进程复用了。确认过期时返回当时的修改时间，否则返回 null。
 * 第一次看到修改时间旧于 STALE_MS 只记下怀疑；之后的调用（调用方的重试）发现同一份记录、同一个修改时间、
 * 并且距第一次已经过了 confirmMs（单调时钟），才算确认。
 */
async function confirmedStale(path: string, record: string, clock: LockClock, confirmMs: number): Promise<number | null> {
  const key = resolve(path)
  const mtimeMs = await mtimeOf(path)
  if (mtimeMs === null || clock.now() - mtimeMs <= STALE_MS) {
    suspicions.delete(key)
    return null
  }
  const seen = suspicions.get(key)
  if (seen === undefined || seen.record !== record || seen.mtimeMs !== mtimeMs) {
    suspicions.set(key, { record, mtimeMs, since: clock.monotonic() })
    return null
  }
  return clock.monotonic() - seen.since >= confirmMs ? mtimeMs : null
}

async function mtimeOf(path: string): Promise<number | null> {
  try {
    return (await stat(path)).mtimeMs
  } catch {
    return null
  }
}

/**
 * 记录里的持有者是否已经不在。own 为 true 时调用方就是本进程、并且已经在登记表里占了位，
 * 所以记录里的 pid 等于本进程时，它只能是上一个同 pid 的进程留下的。
 */
function abandoned(holder: number, own: boolean): boolean {
  if (holder === process.pid) return own
  return !pidAlive(holder)
}

/** 用 `wx` 独占创建锁文件并写入 pid。已存在时返回 false。 */
async function tryCreate(path: string, pid: number): Promise<boolean> {
  let handle
  try {
    handle = await open(path, 'wx', 0o644)
  } catch (error) {
    const code = errnoCode(error)
    if (code === 'EEXIST') return false
    // Windows 上独占创建撞上已存在（或正在被删除）的文件时可能报 EPERM：文件确实在就按占用处理。
    if (code === 'EPERM' && (await exists(path))) return false
    throw error
  }
  try {
    await handle.writeFile(`${pid}\n`)
  } catch (error) {
    // 建好了却没写进 pid（例如磁盘满）：留着它会让别人一直读到不完整的记录，删掉再报错。
    await handle.close()
    await rm(path, { force: true })
    throw error
  }
  await handle.close()
  return true
}

async function readRecord(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, 'utf8')
  } catch {
    return undefined
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path)
    return true
  } catch {
    return false
  }
}

/** 清掉一个持有者已不在的锁。拿不到认领（别人正在接管）时什么也不做，下一轮重新判断。 */
async function takeOver(path: string, record: string, stillStale: () => Promise<boolean>): Promise<void> {
  const claim = `${path}.takeover-${createHash('sha256').update(record).digest('hex').slice(0, 16)}`
  try {
    await writeFile(claim, `${process.pid}\n`, { flag: 'wx', mode: 0o644 })
  } catch (error) {
    const code = errnoCode(error)
    if (code !== 'EEXIST' && code !== 'EPERM') throw error
    await clearStaleClaim(claim)
    await delay(RECORD_RETRY_MS)
    return
  }
  try {
    // 拿到认领后再核对一次：还是那份记录，持有者仍然不在（写到一半的记录也算不在）。
    if ((await readRecord(path)) !== record) return
    if (await stillStale()) await rm(path, { force: true })
  } finally {
    await rm(claim, { force: true }).catch(() => undefined)
  }
}

async function clearStaleClaim(claim: string): Promise<void> {
  try {
    // 认领者在接管途中被杀掉（启动时点了重启、启动超时）：马上清掉，不然接下来几次启动都抢不到锁。
    // 读和删用同步调用连着做：别的接管者可能也在清，隔久了会删掉它刚建好的新认领。
    const holder = parsePid(readFileSync(claim, 'utf8'))
    if (holder !== null && !pidAlive(holder)) {
      rmSync(claim, { force: true })
      return
    }
    const info = await stat(claim)
    if (Date.now() - info.mtimeMs > CLAIM_STALE_MS) await rm(claim, { force: true })
  } catch {
    // 认领文件已经被删掉：正好，下一轮再试。
  }
}

/** 心跳：确认锁还是自己的，再把修改时间改成现在。读写出错（例如磁盘暂时不可用）时不当成丢锁。 */
function refresher(path: string, pid: number, clock: LockClock): () => Promise<boolean> {
  return async () => {
    const record = await readRecord(path)
    if (record === undefined) {
      // 锁文件被删了（例如手工清理了 locks 目录）：重新建回来。建不成说明别人已经建了新锁，按丢锁处理。
      try {
        return await tryCreate(path, pid)
      } catch {
        return true
      }
    }
    if (parsePid(record) !== pid) return false
    const now = new Date(clock.now())
    try {
      await utimes(path, now, now)
    } catch {
      // 改不了修改时间：下一次心跳再试。别人最多在心跳停了 105 秒以上才会接管。
    }
    return true
  }
}

function releaser(path: string, pid: number): () => Promise<void> {
  let released = false
  return async () => {
    if (released) return
    released = true
    // 只删自己的锁：里面已经不是自己的 pid（被人接管过）就不动。
    const record = await readRecord(path)
    if (record !== undefined && parsePid(record) === pid) await rm(path, { force: true })
  }
}

// ───────────────────────────── 启动时取的两把锁 ─────────────────────────────

/** 拿不到锁文件时最多等这么久：上一个小程序可能正在退出（重启、更新）。 */
export const APP_LOCK_WAIT_MS = 5_000
const APP_LOCK_RETRY_MS = 200
/**
 * 已经拿到 Electron 的单实例锁时的确认时间。心跳停了 60 秒以上的持有者如果真的还在，它也持有 Electron 的锁，走不到这一步，
 * 所以这时的旧锁基本就是残留，不用等满 CONFIRM_MS；要在 APP_LOCK_WAIT_MS 之内确认完，否则 pid 被复用时小程序永远起不来。
 */
const APP_LOCK_CONFIRM_MS = 2_000

export interface AppLocksOptions {
  /** Electron 的 app.requestSingleInstanceLock()。userData 要先设好，它按 userData 区分。 */
  electronLock: () => boolean
  /** `<root>/locks/app.lock` */
  path: string
  /** 锁文件被接管了：本进程卡住了很久，另一个小程序已经启动。调用方应当退出，不再写草稿和设置。 */
  onLost: () => void
  logger: CompanionLogger
  clock?: LockClock
  waitMs?: number
}

/** 依次取两把锁，拿不到时返回 null（调用方直接退出）。拿到后自己按心跳续着，直到 release()。 */
export async function acquireAppLocks(options: AppLocksOptions): Promise<{ release(): Promise<void> } | null> {
  if (!options.electronLock()) return null
  const deadline = performance.now() + (options.waitMs ?? APP_LOCK_WAIT_MS)
  for (;;) {
    const lock = await acquireInstanceLock(options.path, process.pid, options.clock, APP_LOCK_CONFIRM_MS)
    if (lock.acquired) {
      const heartbeat = setInterval(() => {
        runTask(options.logger, 'app-lock-heartbeat', async () => {
          if (await lock.refresh()) return
          clearInterval(heartbeat)
          options.onLost()
        })
      }, HEARTBEAT_MS)
      heartbeat.unref()
      return {
        release: () => {
          clearInterval(heartbeat)
          return lock.release()
        },
      }
    }
    if (performance.now() >= deadline) {
      options.logger.warn('app-lock.held', { holder: lock.holderPid })
      return null
    }
    await delay(APP_LOCK_RETRY_MS)
  }
}
