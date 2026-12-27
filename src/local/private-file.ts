// 小程序自己的数据文件（草稿、设置）的写入：同目录临时文件写完 fsync 再改名，断电也不会留下半截的文件。
// 目录 0700、文件 0600：草稿是用户还没存进库的内容，不给同一台电脑上的其他用户看。

import { randomBytes } from 'node:crypto'
import { closeSync, fsyncSync, mkdirSync, openSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { constants, copyFile, link, mkdir, open, rm } from 'node:fs/promises'
import { dirname } from 'node:path'
import { fsyncDir } from '../library/fs-safe.ts'
import { errnoCode } from './process-utils.ts'

const DIR_MODE = 0o700
const FILE_MODE = 0o600

/**
 * 整份替换 file。isCurrent 在改名前一刻调用，返回 false 时放弃这一份，file 不动。
 * 检查和改名在同一个同步步骤里：异步改名交给线程池后收不回来，会盖住随后用 writePrivateFileSync 写的新内容。
 */
export function writePrivateFile(file: string, content: string, isCurrent: () => boolean = () => true): Promise<void> {
  return throughTemp(file, content, (temp) => {
    if (isCurrent()) renameSync(temp, file)
  })
}

/** 只在 file 不存在时创建；已经存在时以 EEXIST 失败，原文件不动。 */
export function createPrivateFile(file: string, content: string): Promise<void> {
  return throughTemp(file, content, async (temp) => {
    try {
      await link(temp, file)
    } catch (error) {
      if (errnoCode(error) === 'EEXIST') throw error
      // FAT、exFAT、部分网络盘不支持硬链接：改用独占复制。
      await copyFile(temp, file, constants.COPYFILE_EXCL)
    }
  })
}

/** 退出前最后一次写入用：不经过事件循环，进程随后退出也不会丢。 */
export function writePrivateFileSync(file: string, content: string): void {
  mkdirSync(dirname(file), { recursive: true, mode: DIR_MODE })
  const temp = tempFor(file)
  try {
    const fd = openSync(temp, 'wx', FILE_MODE)
    try {
      writeFileSync(fd, content)
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    renameSync(temp, file)
  } catch (error) {
    rmSync(temp, { force: true })
    throw error
  }
}

async function throughTemp(file: string, content: string, commit: (temp: string) => void | Promise<void>): Promise<void> {
  const dir = dirname(file)
  await mkdir(dir, { recursive: true, mode: DIR_MODE })
  const temp = tempFor(file)
  try {
    const handle = await open(temp, 'wx', FILE_MODE)
    try {
      await handle.writeFile(content)
      await handle.sync()
    } finally {
      await handle.close()
    }
    await commit(temp)
  } finally {
    // 改名之后临时文件已经不在；失败时、以及用硬链接创建时把它删掉。
    await rm(temp, { force: true })
  }
  await fsyncDir(dir)
}

function tempFor(file: string): string {
  return `${file}.${randomBytes(6).toString('hex')}.tmp`
}
