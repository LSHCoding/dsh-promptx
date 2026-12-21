import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { installStdioGuard } from '../../../src/app/main/stdio-guard.ts'

describe('installStdioGuard', () => {
  it('stops writing stderr after a broken pipe and keeps the process alive', async () => {
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    const guard = installStdioGuard({ stdout, stderr })
    let written = ''
    stderr.on('data', (chunk: Buffer) => {
      written += chunk.toString('utf8')
    })
    guard.writeStderr('before\n')
    stderr.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }))
    stdout.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }))
    guard.writeStderr('after\n')
    await new Promise(r => setTimeout(r, 0))
    expect(written).toBe('before\n')
  })
})
