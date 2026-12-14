// host.openSettings 的 Host 级用例：真实的 cordis Context 里，RPC 要把 'webserver/entry-url' 事件发给监听器，
// 并且监听器里的 this 是 webServer（cordis emit 的 thisArg，和官方 web-app 的 ctx.emit(ctx.webServer, ...) 一致）。
// 纯函数部分见 tests/web/open-settings.spec.ts。

import { afterEach, describe, expect, it, vi } from 'vitest'
import { failOnProcessProblems } from '../companion/process-traps.ts'
import { cleanupHarnesses, setup, waitFor } from './harness.ts'

failOnProcessProblems()

afterEach(async () => {
  vi.unstubAllEnvs()
  await cleanupHarnesses()
})

const BASE_URL = 'http://127.0.0.1:4242/'

async function openedResult(h: Awaited<ReturnType<typeof setup>>): Promise<{ open: string | null; navigated: boolean }> {
  let line: string | undefined
  await waitFor(async () => {
    line = (await h.events()).find(event => / openSettings /.test(event))
    return line !== undefined
  }, 'openSettings result')
  return JSON.parse(line!.replace(/^\d+ openSettings /, '')) as { open: string | null; navigated: boolean }
}

describe.skipIf(process.platform === 'win32')('host.openSettings with the dsh web services', () => {
  it('emits webserver/entry-url with webServer as this and opens the entry the listener pushed', async () => {
    vi.stubEnv('ELECTRON_RUN_AS_NODE', '')
    const webServer = { name: 'web-server' }
    const calls: { self: unknown; baseUrl: unknown; entries: unknown }[] = []
    const h = await setup({ openSettings: true }, (ctx) => {
      ctx.provide('webApp', { getAdvertisedUrl: () => BASE_URL })
      ctx.provide('webServer', webServer)
      type Entry = { label: string; url: string; open: boolean }
      ;(ctx.on as unknown as (name: string, listener: (this: unknown, baseUrl: string, entries: Entry[]) => void) => unknown)(
        'webserver/entry-url',
        function (this: unknown, baseUrl, entries) {
          calls.push({ self: this, baseUrl, entries })
          entries.push({ label: 'dsh web', url: `${baseUrl}?token=t`, open: true })
        },
      )
    })
    const fiber = h.start()
    const result = await openedResult(h)
    expect(result).toEqual({ open: `${BASE_URL}?token=t`, navigated: false })
    expect(calls).toHaveLength(1)
    expect(calls[0]!.baseUrl).toBe(BASE_URL)
    expect(calls[0]!.self).toBe(webServer)
    await fiber.dispose()
  })

  it('returns open=null when webServer is not provided and never emits the event', async () => {
    vi.stubEnv('ELECTRON_RUN_AS_NODE', '')
    let emitted = 0
    const h = await setup({ openSettings: true }, (ctx) => {
      ctx.provide('webApp', { getAdvertisedUrl: () => BASE_URL })
      ;(ctx.on as unknown as (name: string, listener: () => void) => unknown)('webserver/entry-url', () => {
        emitted += 1
      })
    })
    const fiber = h.start()
    const result = await openedResult(h)
    expect(result).toEqual({ open: null, navigated: false })
    expect(emitted).toBe(0)
    await fiber.dispose()
  })
})
