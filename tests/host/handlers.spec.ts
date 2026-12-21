// 请求的分发（审查 F7）。data-handlers.ts（小程序主进程用）：参数检查、「读回草稿之后才能保存」；
// host-handlers.ts（Host 用）：优化和生成标题标签的请求、status 和 settings 通知的检查。

import { describe, expect, it } from 'vitest'
import { attachDataHandlers, type DataHandlerDeps, type DataPeer } from '../../src/data-handlers.ts'
import { attachAgentHandlers, companionStatus, type AgentHandlerDeps } from '../../src/host-handlers.ts'
import { parseAppConfig } from '../../src/settings/store.ts'
import type { DraftApi, HostPeer, LibraryApi, OptimizeApi } from '../../src/services.ts'
import { AGENT_METHODS, COMPANION_REQUEST_METHODS } from '../../src/shared/protocol.ts'
import type { CompanionSettings, CompanionStatus, SettingsData } from '../../src/shared/types.ts'
import { DEFAULT_APP_CONFIG } from '../fixtures/app-config.ts'

type Handler = (params: unknown) => unknown

/** 只记下注册的处理函数，测试直接调用它们。 */
interface FakePeer {
  peer: DataPeer & HostPeer
  methods(): string[]
  call(method: string, params?: unknown): Promise<unknown>
  emit(method: string, params: unknown): void
}

function fakePeer(): FakePeer {
  const handlers = new Map<string, Handler>()
  const listeners = new Map<string, Handler>()
  const peer = {
    handle: (method: string, handler: Handler) => {
      handlers.set(method, handler)
    },
    on: (method: string, listener: Handler) => {
      listeners.set(method, listener)
    },
  } as unknown as DataPeer & HostPeer
  return {
    peer,
    methods: () => [...handlers.keys()],
    call: async (method, params = {}) => {
      const handler = handlers.get(method)
      if (handler === undefined) throw new Error(`no handler for ${method}`)
      return await handler(params)
    },
    emit: (method, params) => {
      listeners.get(method)?.(params)
    },
  }
}

function draftStub(overrides: Partial<DraftApi> = {}): DraftApi {
  return {
    load: () => Promise.resolve(null),
    save: () => Promise.resolve({ updatedAt: '2026-11-08T00:00:00.000Z' }),
    flushSync: () => {},
    ...overrides,
  }
}

function deps(overrides: Partial<DataHandlerDeps> = {}): DataHandlerDeps & { saved: string[] } {
  const saved: string[] = []
  return {
    draft: draftStub({
      save: (input) => {
        saved.push(input.text)
        return Promise.resolve({ updatedAt: '2026-11-08T00:00:00.000Z' })
      },
    }),
    entryDraft: draftStub(),
    library: {} as LibraryApi,
    getSettings: () => SETTINGS_DATA,
    updateSettings: () => Promise.resolve({ ok: true }),
    ...overrides,
    saved,
  }
}

interface RecordingAgentDeps extends AgentHandlerDeps {
  statuses: CompanionStatus[]
  settings: CompanionSettings[]
}

function agentDeps(overrides: Partial<AgentHandlerDeps> = {}): RecordingAgentDeps {
  const statuses: CompanionStatus[] = []
  const settings: CompanionSettings[] = []
  return {
    optimize: {} as OptimizeApi,
    suggestMetadata: () => Promise.resolve(null),
    openSettings: () => ({ open: null, navigated: true }),
    onStatus: (status) => {
      statuses.push(status)
    },
    onSettings: (next) => {
      settings.push(next)
    },
    ...overrides,
    statuses,
    settings,
  }
}

const STATUS: CompanionStatus = { shortcut: null, tray: true, visible: false, locale: 'en', rendererError: null }

const SETTINGS_DATA: SettingsData = {
  config: DEFAULT_APP_CONFIG,
  effectiveLibraryDir: '/home/me/.dsh/promptx/library',
  defaultLibraryDir: '/home/me/.dsh/promptx/library',
  defaultShortcut: 'Control+P',
  defaultInstruction: { zh: '默认', en: 'default' },
  platform: 'darwin',
  hostVersion: '0.1.6',
  runtime: { version: '44.10.2' },
}

describe('attachDataHandlers', () => {
  it('isolates entry-editor recovery from the main draft and requires an independent load on every connection', async () => {
    const entrySaved: string[] = []
    const d = deps({ entryDraft: draftStub({
      save: (input) => { entrySaved.push(input.text); return Promise.resolve({ updatedAt: 'entry' }) },
    }) })
    const first = fakePeer()
    attachDataHandlers(first.peer, d)
    await first.call('draft.load')
    await expect(first.call('entryDraft.save', { text: 'blocked', binding: null, selection: null })).rejects.toMatchObject({ code: 'promptx/draft/unreadable' })
    await first.call('entryDraft.load')
    await first.call('entryDraft.save', { text: 'entry edits', binding: null, selection: null })
    expect(entrySaved).toEqual(['entry edits'])
    expect(d.saved).toEqual([])
    const next = fakePeer()
    attachDataHandlers(next.peer, d)
    await expect(next.call('entryDraft.save', { text: 'blocked again', binding: null, selection: null })).rejects.toMatchObject({ code: 'promptx/draft/unreadable' })
  })

  it('does not allow entry recovery writes after a failed read', async () => {
    const p = fakePeer()
    attachDataHandlers(p.peer, deps({ entryDraft: draftStub({
      load: () => Promise.reject(new Error('corrupt entry recovery')),
    }) }))
    await expect(p.call('entryDraft.load')).rejects.toThrow('corrupt entry recovery')
    await expect(p.call('entryDraft.save', { text: 'x', binding: null, selection: null })).rejects.toMatchObject({ code: 'promptx/draft/unreadable' })
  })

  it('refuses draft.save on a connection that has not read the draft back yet', async () => {
    const d = deps()
    const first = fakePeer()
    attachDataHandlers(first.peer, d)
    await expect(first.call('draft.save', { text: 'x', selection: null, binding: null })).rejects.toMatchObject({ code: 'promptx/draft/unreadable' })
    await first.call('draft.load')
    await first.call('draft.save', { text: 'after load', selection: null, binding: null })
    // 新连接（小程序重启后）要重新读回，不能沿用上一个连接的状态。
    const second = fakePeer()
    attachDataHandlers(second.peer, d)
    await expect(second.call('draft.save', { text: 'y', selection: null, binding: null })).rejects.toMatchObject({ code: 'promptx/draft/unreadable' })
    expect(d.saved).toEqual(['after load'])
  })

  it('does not mark the draft as loaded when loading fails', async () => {
    const d = deps({
      draft: draftStub({ load: () => Promise.reject(new Error('broken')) }),
    })
    const p = fakePeer()
    attachDataHandlers(p.peer, d)
    await expect(p.call('draft.load')).rejects.toThrow('broken')
    await expect(p.call('draft.save', { text: 'x', selection: null, binding: null })).rejects.toMatchObject({ code: 'promptx/draft/unreadable' })
  })

  it('rejects malformed parameters with the field name only', async () => {
    const p = fakePeer()
    attachDataHandlers(p.peer, deps())
    await p.call('draft.load')
    await expect(p.call('draft.save', { text: 42, selection: null, binding: null })).rejects.toMatchObject({ code: 'promptx/internal', detail: 'invalid parameter: text' })
    await expect(p.call('draft.save', { text: 'secret words', selection: { anchor: -1, head: 0 }, binding: null }))
      .rejects.toMatchObject({ detail: 'invalid parameter: selection.anchor' })
  })

  it('forwards an explicit root destination for saving a bound prompt', async () => {
    const p = fakePeer()
    const requests: Parameters<LibraryApi['save']>[0][] = []
    const library = { save: async (params: Parameters<LibraryApi['save']>[0]) => {
      requests.push(params)
      return { kind: 'conflict', conflict: 'destinationOccupied' } as const
    } } as LibraryApi
    attachDataHandlers(p.peer, deps({ library }))
    const input = {
      text: 'body', binding: { libraryDir: '/lib', relPath: 'drafts/a.md', id: 'a', title: 'A', sha256: 'hash', size: 4, savedBody: 'body' },
      folder: null, mode: 'normal', requestId: 'move', libraryDir: '/lib', moveToFolder: '',
    }
    expect(await p.call('library.save', input)).toEqual({ kind: 'conflict', conflict: 'destinationOccupied' })
    expect(requests).toEqual([input])
    await expect(p.call('library.save', { ...input, moveToFolder: 3 })).rejects.toMatchObject({ detail: 'invalid parameter: moveToFolder' })
  })

  it('serves the settings window: settings.get returns the data, settings.update hands the patch to the shared updater (V0.1.6)', async () => {
    const patches: unknown[] = []
    const d = deps({
      updateSettings: (patch) => {
        patches.push(patch)
        return Promise.resolve(patch === null ? { ok: false, errors: {}, error: { code: 'promptx/internal', detail: 'patch must be an object' } } : { ok: true })
      },
    })
    const p = fakePeer()
    attachDataHandlers(p.peer, d)
    expect(await p.call('settings.get')).toEqual(SETTINGS_DATA)
    expect(await p.call('settings.update', { patch: { convertYen: false } })).toEqual({ ok: true })
    // 补丁的形状由 settings/update.ts 检查（和 dsh 配置页同一个函数），这里原样交给它。
    expect(await p.call('settings.update', { patch: null })).toMatchObject({ ok: false })
    expect(patches).toEqual([{ convertYen: false }, null])
    await expect(p.call('settings.update', 'nonsense')).rejects.toMatchObject({ detail: 'invalid parameter: params' })
  })
})

describe('attachAgentHandlers', () => {
  it('together with the data handlers covers the whole request table, without overlap', () => {
    const data = fakePeer()
    attachDataHandlers(data.peer, deps())
    const agent = fakePeer()
    attachAgentHandlers(agent.peer, agentDeps())
    expect(agent.methods().sort()).toEqual([...AGENT_METHODS].sort())
    expect([...data.methods(), ...agent.methods()].sort()).toEqual([...COMPANION_REQUEST_METHODS].sort())
  })

  it('checks parameters before calling the model', async () => {
    const texts: string[] = []
    const p = fakePeer()
    attachAgentHandlers(p.peer, agentDeps({
      suggestMetadata: (text) => {
        texts.push(text)
        return Promise.resolve({ title: 'T', tags: ['a'] })
      },
    }))
    await expect(p.call('library.suggestMetadata', { text: 'body' })).resolves.toEqual({ metadata: { title: 'T', tags: ['a'] } })
    await expect(p.call('library.suggestMetadata', { text: 3 })).rejects.toMatchObject({ detail: 'invalid parameter: text' })
    await expect(p.call('optimize.start', 'nonsense')).rejects.toMatchObject({ detail: 'invalid parameter: params' })
    expect(texts).toEqual(['body'])
  })

  it('passes valid status notifications on and drops malformed ones', () => {
    const d = agentDeps()
    const p = fakePeer()
    attachAgentHandlers(p.peer, d)
    p.emit('status', STATUS)
    p.emit('status', { ...STATUS, locale: 'fr' })
    p.emit('status', { ...STATUS, rendererError: 'crashed' })
    p.emit('status', 'nonsense')
    expect(d.statuses).toEqual([STATUS])
  })

  it('passes settings on with broken fields replaced, and drops anything without a library folder', () => {
    const d = agentDeps()
    const p = fakePeer()
    attachAgentHandlers(p.peer, d)
    p.emit('settings', { config: { ...DEFAULT_APP_CONFIG, convertYen: false, hideOnBlur: 'yes' }, effectiveLibraryDir: '/lib' })
    p.emit('settings', { config: DEFAULT_APP_CONFIG })
    p.emit('settings', 'nonsense')
    expect(d.settings).toEqual([{ config: { ...parseAppConfig({}), globalShortcut: 'Control+P', convertYen: false }, effectiveLibraryDir: '/lib' }])
  })
})

describe('companionStatus', () => {
  it('accepts the documented shape', () => {
    const crashed = { ...STATUS, locale: 'zh', rendererError: { code: 'promptx/companion/renderer-gone', detail: 'oom' } }
    expect(companionStatus(crashed)).toEqual(crashed)
    const shortcut = { ...STATUS, shortcut: { accelerator: 'Control+P', registered: true } }
    expect(companionStatus(shortcut)).toEqual(shortcut)
  })

  it('rejects missing or wrongly typed fields', () => {
    expect(companionStatus(null)).toBeNull()
    expect(companionStatus({ ...STATUS, tray: 'yes' })).toBeNull()
    expect(companionStatus({ ...STATUS, shortcut: 'Control+P' })).toBeNull()
    expect(companionStatus({ shortcut: null, tray: true, visible: false })).toBeNull()
    expect(companionStatus({ ...STATUS, rendererError: { detail: 'no code' } })).toBeNull()
    expect(companionStatus({ ...STATUS, rendererError: { code: 'x', detail: 3 } })).toBeNull()
  })

  it('caps a long error detail', () => {
    const parsed = companionStatus({ ...STATUS, rendererError: { code: 'promptx/companion/renderer-gone', detail: 'x'.repeat(1_000) } })
    expect(parsed?.rendererError?.detail).toHaveLength(300)
  })
})
