// 草稿文件 `<root>/drafts/main.json`、`entry.json`（需求 E-02、F-01、6.5、N-02；V0.1.0 design-spec 4.5，V0.1.10 design-spec 4.4）。
//
// 读不出来、不是 JSON、版本不认识、不合 schema 都报 promptx/draft/unreadable，绝不当成「没有草稿」：
// 那样小窗会显示可编辑的空草稿，第一次自动保存就把原来的内容覆盖掉。成功 load() 之前 save() 一律拒绝，原因相同。
// 只有文件不存在才是「没有草稿」。读取失败后可以再 load() 重试（小窗的「重试」）。
//
// 同一份草稿的读写排成一队，后发的保存总是最后落盘。

import { readFile } from 'node:fs/promises'
import { errnoCode } from '../local/process-utils.ts'
import { writePrivateFile, writePrivateFileSync } from '../local/private-file.ts'
import type { DraftApi } from '../services.ts'
import { parseDraftRecord } from '../shared/draft-record.ts'
import { PromptxError } from '../shared/errors.ts'
import type { DraftRecord } from '../shared/types.ts'

export interface FileDraftOptions {
  file: string
  /** 独立条目编辑器的草稿多存标题和标签（entryMetadata）。 */
  scope?: 'main' | 'entry'
  now?: () => Date
}

export function createFileDraft(options: FileDraftOptions): DraftApi {
  const now = options.now ?? (() => new Date())
  let loaded = false
  let tail: Promise<unknown> = Promise.resolve()
  /** 已经答应保存、还没写完的最新内容；都写完时为 null。 */
  let unwritten: string | null = null
  /** 保存的编号。编号不大于 flushedSeq 的内容已经被 flushSync 写下的更新内容取代。 */
  let lastSeq = 0
  let flushedSeq = 0

  function enqueue<T>(task: () => Promise<T>): Promise<T> {
    const result = tail.then(task)
    tail = result.catch(() => undefined)
    return result
  }

  return {
    load: () => enqueue(async () => {
      try {
        const record = await readRecord(options.file)
        loaded = true
        return record
      } catch (error) {
        loaded = false
        throw error
      }
    }),

    save: async (input) => {
      if (!loaded) throw new PromptxError('promptx/draft/unreadable', 'not-loaded')
      const updatedAt = now().toISOString()
      let content: string
      try {
        // 写之前按同一份 schema 校验：不合格的值写进去，下次就整份读不出来
        const { text, selection, binding, entryMetadata } = input
        content = `${JSON.stringify(parseDraftRecord({
          version: 1, text, selection, binding, updatedAt,
          ...(options.scope === 'entry' && entryMetadata !== undefined ? { entryMetadata } : {}),
        }))}\n`
      } catch {
        throw new PromptxError('promptx/draft/write-failed', 'invalid-record')
      }
      unwritten = content
      const seq = ++lastSeq
      try {
        await enqueue(() => writePrivateFile(options.file, content, () => seq > flushedSeq))
      } catch (error) {
        // 只带错误码：系统的错误信息里有数据目录的路径
        throw new PromptxError('promptx/draft/write-failed', errnoCode(error) ?? 'unknown')
      } finally {
        if (unwritten === content) unwritten = null
      }
      return { updatedAt }
    },

    flushSync: () => {
      if (unwritten === null) return
      writePrivateFileSync(options.file, unwritten)
      // 队列里更早的保存可能正写到一半，改名会盖住这一份：崩溃退出时没有机会再写一次，所以让它们都不再改名。
      flushedSeq = lastSeq
      unwritten = null
    },
  }
}

async function readRecord(file: string): Promise<DraftRecord | null> {
  let text: string
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    const code = errnoCode(error)
    if (code === 'ENOENT') return null
    throw new PromptxError('promptx/draft/unreadable', code ?? 'unknown')
  }
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    throw new PromptxError('promptx/draft/unreadable', 'malformed-medium')
  }
  if (typeof raw === 'object' && raw !== null && 'version' in raw && raw.version !== 1) {
    throw new PromptxError('promptx/draft/unreadable', 'version-mismatch')
  }
  try {
    return parseDraftRecord(raw)
  } catch {
    throw new PromptxError('promptx/draft/unreadable', 'invalid-record')
  }
}
