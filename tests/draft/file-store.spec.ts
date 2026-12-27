import { chmod, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createFileDraft } from '../../src/draft/file-store.ts'
import { draftPath } from '../../src/paths.ts'
import type { DraftApi } from '../../src/services.ts'
import type { Binding, DraftRecord } from '../../src/shared/types.ts'
import { canTestPermissions, exists, installCrashTraps, useTempDirs } from '../library/helpers.ts'

installCrashTraps()
const temp = useTempDirs()

const NOW = new Date('2026-12-21T12:00:00.000Z')

const BINDING: Binding = {
  libraryDir: '/Users/me/.dsh/promptx/library',
  relPath: '写作/代码审查清单.md',
  id: 'prompt_20261107_120000_1a2b3c4d',
  title: '代码审查清单',
  sha256: 'a'.repeat(64),
  size: 1234,
  savedBody: '# 代码审查\n',
}

function recordOf(text: string): DraftRecord {
  return { version: 1, text, selection: { anchor: 1, head: 3 }, binding: BINDING, updatedAt: NOW.toISOString() }
}

function draftAt(file: string, scope: 'main' | 'entry' = 'main'): DraftApi {
  return createFileDraft({ file, scope, now: () => NOW })
}

async function put(file: string, content: string): Promise<void> {
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, content)
}

async function stored(file: string): Promise<DraftRecord> {
  return JSON.parse(await readFile(file, 'utf8')) as DraftRecord
}

describe('draft files (E-02, F-01, design-spec 4.5, V0.1.10 design-spec 4.4)', () => {
  it('keeps entry edits in a separate file and recovers them without changing the main draft', async () => {
    const root = await temp.make()
    const main = draftAt(draftPath(root, 'main'))
    const entry = draftAt(draftPath(root, 'entry'), 'entry')
    await main.load()
    await main.save({ text: 'main remains', selection: { anchor: 2, head: 2 }, binding: null })
    await entry.load()
    const entryMetadata = { title: '审查提示词', tags: 'Code Review, 风格检查,', savedTags: ['旧标签'], folder: '' }
    await entry.save({ text: 'unsaved entry edits', selection: { anchor: 3, head: 3 }, binding: BINDING, entryMetadata })
    expect((await main.load())?.text).toBe('main remains')
    expect(await draftAt(draftPath(root, 'entry'), 'entry').load())
      .toMatchObject({ text: 'unsaved entry edits', binding: BINDING, selection: { anchor: 3, head: 3 }, entryMetadata })
  })

  it('starts empty, saves a record and reads it back after a restart', async () => {
    const file = draftPath(await temp.make(), 'main')
    const first = draftAt(file)
    expect(await first.load()).toBeNull()
    expect(await exists(file)).toBe(false)
    expect(await first.save({ text: '草稿\n第二行', selection: { anchor: 1, head: 3 }, binding: BINDING })).toEqual({ updatedAt: NOW.toISOString() })
    expect(await draftAt(file).load()).toEqual(recordOf('草稿\n第二行'))
    // 没有留下临时文件。
    expect(await readdir(dirname(file))).toEqual(['main.json'])
  })

  it('keeps exactly the DraftRecord fields', async () => {
    const file = draftPath(await temp.make(), 'main')
    const draft = draftAt(file)
    await draft.load()
    await draft.save({ text: 'x', selection: null, binding: null })
    expect(await stored(file)).toEqual({ version: 1, text: 'x', selection: null, binding: null, updatedAt: NOW.toISOString() })
  })

  it('keeps the files private to the user (POSIX)', async (ctx) => {
    if (process.platform === 'win32') ctx.skip()
    const file = draftPath(await temp.make(), 'main')
    const draft = draftAt(file)
    await draft.load()
    await draft.save({ text: 'x', selection: null, binding: null })
    expect((await stat(file)).mode & 0o777).toBe(0o600)
    expect((await stat(dirname(file))).mode & 0o777).toBe(0o700)
  })

  it('refuses to save before a successful load in this process', async () => {
    const file = draftPath(await temp.make(), 'main')
    const draft = draftAt(file)
    await expect(draft.save({ text: 'x', selection: null, binding: null })).rejects.toMatchObject({ code: 'promptx/draft/unreadable', detail: 'not-loaded' })
    expect(await exists(file)).toBe(false)
  })

  it.each([
    ['malformed JSON', '{ "version": ', 'malformed-medium'],
    ['an empty file', '', 'malformed-medium'],
    ['a version 2 stamp', JSON.stringify({ ...recordOf('newer'), version: 2 }), 'version-mismatch'],
    ['a record that fails the schema', JSON.stringify({ ...recordOf('x'), text: 5 }), 'invalid-record'],
    ['something that is not an object', '[]', 'invalid-record'],
  ])('reports %s as unreadable and never overwrites it', async (_label, content, code) => {
    const file = draftPath(await temp.make(), 'main')
    await put(file, content)
    const draft = draftAt(file)
    await expect(draft.load()).rejects.toMatchObject({ code: 'promptx/draft/unreadable', detail: code })
    await expect(draft.save({ text: '', selection: null, binding: null })).rejects.toMatchObject({ code: 'promptx/draft/unreadable' })
    draft.flushSync()
    await expect(draft.load()).rejects.toMatchObject({ code: 'promptx/draft/unreadable' })
    expect(await readFile(file, 'utf8')).toBe(content)
  })

  it('reports a draft file without read permission as unreadable (POSIX)', async (ctx) => {
    if (!canTestPermissions) ctx.skip()
    const file = draftPath(await temp.make(), 'main')
    const content = JSON.stringify(recordOf('secret draft'))
    await put(file, content)
    await chmod(file, 0o000)
    const draft = draftAt(file)
    await expect(draft.load()).rejects.toMatchObject({ code: 'promptx/draft/unreadable', detail: 'EACCES' })
    await expect(draft.save({ text: '', selection: null, binding: null })).rejects.toMatchObject({ code: 'promptx/draft/unreadable' })
    await chmod(file, 0o644)
    expect(await readFile(file, 'utf8')).toBe(content)
  })

  it('reads again on the next load once the file is fixed', async () => {
    const file = draftPath(await temp.make(), 'main')
    await put(file, 'garbage')
    const draft = draftAt(file)
    await expect(draft.load()).rejects.toMatchObject({ code: 'promptx/draft/unreadable' })
    await writeFile(file, JSON.stringify(recordOf('recovered')))
    expect(await draft.load()).toEqual(recordOf('recovered'))
    await draft.save({ text: 'after retry', selection: null, binding: null })
    expect((await stored(file)).text).toBe('after retry')
  })

  it('stops accepting saves when a later load finds the file unreadable', async () => {
    const file = draftPath(await temp.make(), 'main')
    const draft = draftAt(file)
    await draft.load()
    await draft.save({ text: 'good', selection: null, binding: null })
    await writeFile(file, 'damaged from outside')
    await expect(draft.load()).rejects.toMatchObject({ code: 'promptx/draft/unreadable' })
    await expect(draft.save({ text: 'x', selection: null, binding: null })).rejects.toMatchObject({ code: 'promptx/draft/unreadable' })
    expect(await readFile(file, 'utf8')).toBe('damaged from outside')
  })

  it('writes saves in order: the last one requested is the one on disk, and a load waits for them', async () => {
    const file = draftPath(await temp.make(), 'main')
    const draft = draftAt(file)
    await draft.load()
    const order: number[] = []
    // 长短交替：并发写的话，短的会先写完、被长的盖住。
    const saves = Array.from({ length: 20 }, (_, index) => draft
      .save({ text: `${index}:${'x'.repeat(index % 2 === 0 ? 200_000 : 1)}`, selection: null, binding: null })
      .then(() => order.push(index)))
    const loaded = draft.load()
    await Promise.all(saves)
    expect(order).toEqual(Array.from({ length: 20 }, (_, index) => index))
    expect((await loaded)?.text).toBe('19:x')
    expect((await stored(file)).text).toBe('19:x')
  })

  it('flushSync puts the newest unfinished save on disk before returning', async () => {
    const file = draftPath(await temp.make(), 'main')
    const draft = draftAt(file)
    await draft.load()
    draft.flushSync()
    expect(await exists(file)).toBe(false)
    const first = draft.save({ text: 'older', selection: null, binding: null })
    const second = draft.save({ text: 'newest', selection: null, binding: null })
    draft.flushSync()
    expect((JSON.parse(readFileSync(file, 'utf8')) as DraftRecord).text).toBe('newest')
    // 排在前面的一份随后才写完，不能盖住它；也不留下临时文件。
    await first
    expect((JSON.parse(readFileSync(file, 'utf8')) as DraftRecord).text).toBe('newest')
    await second
    expect((await stored(file)).text).toBe('newest')
    expect(await readdir(dirname(file))).toEqual([basename(file)])
  })

  it('still writes a save requested after flushSync', async () => {
    const file = draftPath(await temp.make(), 'main')
    const draft = draftAt(file)
    await draft.load()
    const older = draft.save({ text: 'older', selection: null, binding: null })
    draft.flushSync()
    const later = draft.save({ text: 'typed later', selection: null, binding: null })
    await Promise.all([older, later])
    expect((await stored(file)).text).toBe('typed later')
  })

  it('keeps the queued saves when flushSync itself fails (POSIX)', async (ctx) => {
    if (!canTestPermissions) ctx.skip()
    const file = draftPath(await temp.make(), 'main')
    const draft = draftAt(file)
    await draft.load()
    await draft.save({ text: 'saved', selection: null, binding: null })
    await chmod(dirname(file), 0o555)
    const queued = [1, 2].map(index => draft.save({ text: `queued ${index}`, selection: null, binding: null }))
    try {
      expect(() => {
        draft.flushSync()
      }).toThrow('EACCES')
    } finally {
      await chmod(dirname(file), 0o700)
    }
    // 第一份可能在恢复权限之前就写失败了，第二份一定要写成。
    await Promise.allSettled(queued)
    expect((await stored(file)).text).toBe('queued 2')
  })

  it('validates the record before writing so a bad value can never lock the draft', async () => {
    const file = draftPath(await temp.make(), 'main')
    const draft = draftAt(file)
    await draft.load()
    await draft.save({ text: 'good', selection: null, binding: null })
    await expect(draft.save({ text: 'bad', selection: { anchor: -1, head: 0 }, binding: null }))
      .rejects.toMatchObject({ code: 'promptx/draft/write-failed', detail: 'invalid-record' })
    expect((await draft.load())?.text).toBe('good')
  })

  it('reports write failures, keeps the previous record and accepts the next save (POSIX)', async (ctx) => {
    if (!canTestPermissions) ctx.skip()
    const file = draftPath(await temp.make(), 'main')
    const draft = draftAt(file)
    await draft.load()
    await draft.save({ text: 'kept', selection: null, binding: null })
    await chmod(dirname(file), 0o555)
    try {
      await expect(draft.save({ text: 'lost', selection: null, binding: null })).rejects.toMatchObject({ code: 'promptx/draft/write-failed', detail: 'EACCES' })
    } finally {
      await chmod(dirname(file), 0o755)
    }
    expect((await draft.load())?.text).toBe('kept')
    await draft.save({ text: 'next', selection: null, binding: null })
    expect((await stored(file)).text).toBe('next')
  })

  it('does not take a deleted file for an unreadable one', async () => {
    const file = draftPath(await temp.make(), 'main')
    const draft = draftAt(file)
    await draft.load()
    await draft.save({ text: 'x', selection: null, binding: null })
    await rm(join(dirname(file)), { recursive: true })
    expect(await draft.load()).toBeNull()
    await draft.save({ text: 'again', selection: null, binding: null })
    expect((await stored(file)).text).toBe('again')
  })
})
