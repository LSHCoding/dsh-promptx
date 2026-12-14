import { mkdir, readdir, realpath, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { sha256Hex } from '../../src/library/fs-safe.ts'
import { foldPath } from '../../src/library/scan.ts'
import { installCrashTraps, makeService, readText, testLockDir, useTempDirs, writeTree } from './helpers.ts'

installCrashTraps()
const temp = useTempDirs()

// 库写入锁（titles 锁）由同一个 dsh 数据目录下的所有 profile 共用。dsh-atomic-write 0.3 起等锁超时抛 FILE_LOCK_TIMEOUT，
// 原样附在错误后面只会显示「写入文件失败（FILE_LOCK_TIMEOUT）」，这里确认它换成了能说成一句话的 library-lock-timeout。

const PROMPT = '---\nid: prompt_20261101_000000_abcdef01\ntitle: A\n---\n# A\n'

/** 照 LibraryService.#withLibraryWriteLock 的命名算锁文件：`<lockDir>/titles-<库 realpath 折叠后 SHA-256 的前 16 位>.lock`。 */
async function writeLockFileOf(lockDir: string, root: string): Promise<string> {
  const key = sha256Hex(Buffer.from(foldPath(await realpath(root), process.platform), 'utf8')).slice(0, 16)
  return join(lockDir, `titles-${key}.lock`)
}

/** 用当前进程的 pid 占住锁：持有者还活着，withFileLock 不会接管，只能等到超时。 */
async function holdWriteLock(root: string): Promise<void> {
  const lockDir = testLockDir()
  await mkdir(lockDir, { recursive: true })
  await writeFile(await writeLockFileOf(lockDir, root), `${process.pid}\n`)
}

describe('library write lock held by another dsh', () => {
  it('reports library-lock-timeout when changing a prompt and leaves the file untouched', async () => {
    const root = await temp.make()
    await writeTree(root, { 'a.md': PROMPT })
    await holdWriteLock(root)
    const service = makeService(root, {}, { writeLockWaitMs: 100 })
    const error = await service.updateMeta({ relPath: 'a.md', patch: { favorite: true }, addFrontMatter: false })
      .then(() => undefined, (caught: unknown) => caught)
    expect(error).toMatchObject({ code: 'promptx/library/write-failed', detail: 'library-lock-timeout' })
    const detail = (error as { detail: string }).detail
    expect(detail).not.toContain('FILE_LOCK_TIMEOUT')
    expect(detail).not.toContain(testLockDir())
    expect(await readText(root, 'a.md')).toBe(PROMPT)
  })

  it('keeps the move-failed code for a delete that waits on the write lock, and moves nothing', async () => {
    const root = await temp.make()
    await writeTree(root, { 'a.md': PROMPT })
    await holdWriteLock(root)
    const service = makeService(root, {}, { writeLockWaitMs: 100 })
    // 删除先拿回收站记录锁、再拿库写入锁：等不到的是后者，所以不能说成「回收站记录被锁住」
    await expect(service.delete('a.md')).rejects.toMatchObject({ code: 'promptx/library/move-failed', detail: 'library-lock-timeout' })
    expect(await readText(root, 'a.md')).toBe(PROMPT)
    expect(await readdir(join(root, '_trash'))).toEqual([])
  })

  it('still reports a lock directory that cannot be created as the system error', async () => {
    const root = await temp.make()
    const elsewhere = await temp.make()
    await writeTree(root, { 'a.md': PROMPT })
    // lockDir 是个文件：mkdir 失败，不是等锁超时
    const lockDir = join(elsewhere, 'locks')
    await writeFile(lockDir, '')
    const service = makeService(root, { lockDir }, { writeLockWaitMs: 100 })
    const error = await service.updateMeta({ relPath: 'a.md', patch: { favorite: true }, addFrontMatter: false })
      .then(() => undefined, (caught: unknown) => caught)
    expect(error).toMatchObject({ code: 'promptx/library/write-failed' })
    expect((error as { detail: string }).detail).toMatch(/^E[A-Z]+: /)
    expect(await readText(root, 'a.md')).toBe(PROMPT)
  })
})
