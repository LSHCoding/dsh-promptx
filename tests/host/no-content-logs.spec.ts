// 日志和错误里不出现 Prompt 内容（需求 N-02，testing-plan 第 3 节 tests/host/no-content-logs.spec.ts，审查 F7）。
// 模拟小程序用一个哨兵字符串走一遍草稿保存、库的新建、读取、收藏、改标题、过期绑定的保存、删除、回收站、
// 不存在的和越界的路径、搜索、改优化指令、优化（模拟模型，第二轮失败），退出时再写回一次草稿。
// 之后检查：Host 的全部日志（含 debug）、小程序的日志、返回给界面的每个错误里都没有哨兵。

import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context, Message } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import type { LlmChunk, LlmLike } from '../../src/services.ts'
import { failOnProcessProblems } from '../companion/process-traps.ts'
import { cleanupHarnesses, setup, tempDir, waitFor } from './harness.ts'

failOnProcessProblems()

afterEach(async () => {
  await cleanupHarnesses()
})

const SECRET = 'SENTINEL-7f3a9c-内容'

/** 第一轮返回带哨兵的候选，之后的轮次以网络错误结束（错误信息本身不含内容）。 */
function fakeLlm() {
  let calls = 0
  return {
    async* stream(options: Parameters<LlmLike['stream']>[0]): AsyncGenerator<LlmChunk> {
      await Promise.resolve()
      if (options.purpose === 'promptx-library-metadata') throw new Error(`${SECRET} model failure`)
      calls += 1
      if (calls === 1) {
        yield { type: 'text-delta', index: 0, text: `Improved:\n\n\`\`\`prompt\n${SECRET} better\n\`\`\`\n` }
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'TRANSPORT', message: 'socket hang up' } } }
    },
    resolveModelInfo: () => Promise.resolve({ name: 'Fake Model' }),
  }
}

function serialize(value: unknown): string {
  if (value instanceof Error) return `${value.name}: ${value.message}\n${value.stack ?? ''}`
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value) ?? String(value)
  } catch {
    return String(value)
  }
}

describe.skipIf(process.platform === 'win32')('no prompt content in logs (N-02)', () => {
  it('keeps the sentinel out of the Host and companion logs, the config-page status and error details', async () => {
    const logs: string[] = []
    const library = join(await tempDir('promptx-host-library-'), 'library')
    const h = await setup({ typed: null, flush: `${SECRET} flush`, sweep: SECRET }, (ctx: Context) => {
      ctx.logger.exporter({
        levels: { default: 3 },
        export: (message: Message) => {
          logs.push(`${message.name} ${message.type} ${message.args.map(serialize).join(' ')}`)
        },
      })
      ctx.provide('llm', fakeLlm())
      ctx.provide('agentDefaultModel', { currentSelection: () => ({ provider: 'fake', model: 'fake-1' }) })
    })
    const fiber = h.start({ libraryDir: library })
    await waitFor(async () => (await h.events()).some(line => line.endsWith(' sweep done')), 'sweep', 30_000)
    const status = await h.status()
    // 重启一次，走到退出前写回草稿那一步。
    expect((await h.post('/api/dsh-promptx/companion', { action: 'restart' })).status).toBe(200)
    await waitFor(async () => (await h.events()).some(line => line.endsWith(' flush ok')), 'flush')
    await fiber.dispose()

    const events = await h.events()
    const steps = events.filter(line => line.includes(' step '))
    // 每一步都真的走到了：该成功的成功，该失败的失败。
    for (const name of [
      'draft.save', 'library.save', 'library.read', 'favorite', 'rename', 'library.delete', 'trash.list', 'trash.read',
      'trash.restore', 'library.list', 'settings.update', 'library.suggestMetadata', 'optimize.start', 'optimize.followup', 'optimize.state',
    ]) {
      expect(steps.some(line => line.includes(` step ${name} ok`)), name).toBe(true)
    }
    expect(events.some(line => line.endsWith('metadata manual fallback'))).toBe(true)
    for (const name of ['missing read', 'bad path', 'bad folder']) {
      expect(steps.some(line => line.includes(` step ${name} error `)), name).toBe(true)
    }
    expect(events.some(line => line.endsWith(' flush ok'))).toBe(true)

    for (const line of steps.filter(item => item.includes(' error '))) expect(line).not.toContain(SECRET)
    // 配置页要显示优化指令，它是用户自己写的配置，不算泄露；状态里的其他内容都不能有。
    expect(JSON.stringify({ ...status, config: { ...status.config, optimizeInstruction: '' } })).not.toContain(SECRET)
    expect(logs.length).toBeGreaterThan(0)
    const leaked = logs.filter(line => line.includes(SECRET))
    expect(leaked).toEqual([])
    const companionLog = await readFile(join(h.root, 'mock-log.txt'), 'utf8')
    expect(companionLog).toContain('host.connected')
    expect(companionLog).not.toContain(SECRET)
  })
})
