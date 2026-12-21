// @vitest-environment jsdom
// 没有 dsh 时的小窗（V0.1.10 design-spec 6）：优化和保存的提示、dsh 换了之后会话的断开与接续。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render, screen } from '@testing-library/react'
import type { OptimizeSession } from '../../../src/shared/types.ts'
import type { AppController } from '../../../src/app/renderer/controller/app.ts'
import { SessionPane } from '../../../src/app/renderer/components/SessionPane.tsx'
import { ControllerContext } from '../../../src/app/renderer/components/hooks.ts'
import {
  chooseDialog,
  config,
  fail,
  FakeBridge,
  ok,
  openDialog,
  round,
  session,
  settle,
  startController,
  toastText,
  trapUnhandled,
  type,
} from './helpers.ts'

let checkUnhandled: () => void
const controllers: AppController[] = []

beforeEach(() => {
  vi.useFakeTimers()
  checkUnhandled = trapUnhandled()
})

afterEach(() => {
  cleanup()
  for (const controller of controllers.splice(0)) controller.dispose()
  vi.useRealTimers()
  checkUnhandled()
})

const OFFLINE = config({ dsh: null })

async function start(bridge: FakeBridge): Promise<AppController> {
  const controller = await startController(bridge)
  controllers.push(controller)
  return controller
}

function mountPane(controller: AppController): void {
  render(
    <ControllerContext.Provider value={controller}>
      <SessionPane />
    </ControllerContext.Provider>,
  )
}

async function changeDsh(bridge: FakeBridge, dsh: { id: number; profile: string } | null): Promise<void> {
  bridge.configValue = config({ dsh })
  bridge.emit('config', bridge.configValue)
  await settle()
}

const RUNNING = session('s1', [round('r1', { status: 'running', input: '原始草稿', reply: '正在写' })])

describe('没有 dsh 时优化', () => {
  it('编辑区的优化按钮照常发请求，失败时提示要先打开 dsh，草稿不变', async () => {
    const bridge = new FakeBridge()
    bridge.configValue = OFFLINE
    bridge.handle('optimize.start', () => fail('promptx/dsh/offline'))
    const controller = await start(bridge)
    type(controller, '原始草稿')
    await controller.optimize.toggle()
    expect(bridge.callsTo('optimize.start')).toEqual([{ text: '原始草稿' }])
    expect(toastText(controller)).toBe('优化需要 DeepSeek Harness，请先打开 dsh')
    expect(controller.editor.getText()).toBe('原始草稿')
    expect(controller.optimize.state.submitting).toBe(false)
  })

  it('聊天栏发送失败后输入框里的文字还在', async () => {
    const bridge = new FakeBridge()
    bridge.configValue = OFFLINE
    bridge.handle('optimize.start', () => fail('promptx/dsh/offline'))
    const controller = await start(bridge)
    controller.optimize.setFollowup('聊天栏的 Prompt')
    await controller.optimize.sendMessage()
    expect(toastText(controller)).toBe('优化需要 DeepSeek Harness，请先打开 dsh')
    expect(controller.optimize.state.followup).toBe('聊天栏的 Prompt')
    expect(controller.optimize.state.session).toBeNull()
  })

  it('启动时没有 dsh 不问会话；聊天栏空状态说明同一件事', async () => {
    const bridge = new FakeBridge()
    bridge.configValue = OFFLINE
    const controller = await start(bridge)
    expect(bridge.callsTo('optimize.state')).toEqual([])
    mountPane(controller)
    expect(screen.getByText('优化需要 DeepSeek Harness，请先打开 dsh')).toBeTruthy()
    expect(screen.queryByText(/用 dsh 的默认模型改写/)).toBeNull()
  })

  it('有 dsh 时启动照常恢复会话', async () => {
    const bridge = new FakeBridge()
    bridge.handle('optimize.state', () => ok({ session: session('s1', [round('r1', { status: 'done', candidate: 'x' })]) }))
    const controller = await start(bridge)
    expect(controller.optimize.state.session?.id).toBe('s1')
  })
})

describe('没有 dsh 时保存新 Prompt', () => {
  it('不请求标题标签，直接打开手填对话框并说明原因', async () => {
    const bridge = new FakeBridge()
    bridge.configValue = OFFLINE
    const controller = await start(bridge)
    type(controller, '待保存的正文')
    const saving = controller.save()
    await settle()
    expect(bridge.callsTo('library.suggestMetadata')).toEqual([])
    const dialog = openDialog(controller)
    expect(dialog.message).toBe('dsh 没有打开，请手填标题和标签')
    expect(dialog.form).toEqual({ title: '', tags: '' })
    chooseDialog(controller, 'cancel')
    expect(await saving).toBe('cancelled')
    expect(controller.editor.getText()).toBe('待保存的正文')
  })
})

describe('dsh 换了之后的会话', () => {
  async function withSession(): Promise<{ bridge: FakeBridge; controller: AppController }> {
    const bridge = new FakeBridge()
    bridge.handle('optimize.state', () => ok({ session: structuredClone(RUNNING) }))
    const controller = await start(bridge)
    expect(controller.optimize.state.session?.id).toBe('s1')
    return { bridge, controller }
  }

  it('dsh 退出：进行中的一轮在本地记为失败，内容保留，追加输入框里的文字保留', async () => {
    const { bridge, controller } = await withSession()
    controller.optimize.setFollowup('还没发的追加要求')
    await changeDsh(bridge, null)
    const state = controller.optimize.state
    expect(state.detached).toBe(true)
    expect(state.session?.rounds[0]).toMatchObject({ status: 'failed', reply: '正在写', input: '原始草稿' })
    expect(state.followup).toBe('还没发的追加要求')
    expect(bridge.callsTo('optimize.state')).toHaveLength(1)
  })

  it('旧 dsh 迟到的增量和快照不会让断开的会话复活', async () => {
    const { bridge, controller } = await withSession()
    await changeDsh(bridge, null)
    bridge.emit('optimize.event', { type: 'delta', sessionId: 's1', roundId: 'r1', text: '迟到' })
    bridge.emit('optimize.event', { type: 'session', session: structuredClone(RUNNING) })
    bridge.emit('optimize.event', { type: 'session', session: null })
    const state = controller.optimize.state
    expect(state.session?.rounds[0]).toMatchObject({ status: 'failed', reply: '正在写' })
    expect(state.detached).toBe(true)
  })

  it('换成新的 dsh 且会话编号不同：断开；编号相同：继续', async () => {
    const { bridge, controller } = await withSession()
    bridge.handle('optimize.state', () => ok({ session: null }))
    await changeDsh(bridge, { id: 2, profile: 'other' })
    expect(bridge.callsTo('optimize.state')).toHaveLength(2)
    expect(controller.optimize.state.detached).toBe(true)

    const same: OptimizeSession = session('s1', [round('r1', { status: 'done', reply: '写完了', candidate: 'x' })])
    bridge.handle('optimize.state', () => ok({ session: same }))
    await changeDsh(bridge, { id: 3, profile: 'other' })
    expect(controller.optimize.state.detached).toBe(false)
    expect(controller.optimize.state.session?.rounds[0]).toMatchObject({ status: 'done', reply: '写完了' })
  })

  it('没有断开的会话换 dsh 后仍是同一个会话：不变化', async () => {
    const { bridge, controller } = await withSession()
    await changeDsh(bridge, { id: 2, profile: 'test' })
    expect(controller.optimize.state.detached).toBe(false)
    expect(controller.optimize.state.session?.rounds[0]?.status).toBe('running')
  })

  it('没有会话时 dsh 换了不发请求', async () => {
    const bridge = new FakeBridge()
    const controller = await start(bridge)
    await changeDsh(bridge, null)
    await changeDsh(bridge, { id: 2, profile: 'test' })
    expect(bridge.callsTo('optimize.state')).toHaveLength(1)
    expect(controller.optimize.state.detached).toBe(false)
  })

  it('断开后清空只清本地，不发请求；重试和追加不发请求', async () => {
    const { bridge, controller } = await withSession()
    controller.optimize.setFollowup('还没发的追加要求')
    await changeDsh(bridge, null)
    await controller.optimize.retry('r1')
    await controller.optimize.sendMessage()
    expect(bridge.callsTo('optimize.retry')).toEqual([])
    expect(bridge.callsTo('optimize.followup')).toEqual([])
    await controller.optimize.clear()
    expect(bridge.callsTo('optimize.clear')).toEqual([])
    expect(controller.optimize.state).toMatchObject({ session: null, detached: false, followup: '' })
  })

  it('断开后在编辑区重新优化会替换它', async () => {
    const { bridge, controller } = await withSession()
    await changeDsh(bridge, null)
    bridge.handle('optimize.state', () => ok({ session: null }))
    await changeDsh(bridge, { id: 2, profile: 'test' })
    expect(controller.optimize.state.detached).toBe(true)
    bridge.handle('optimize.start', ({ text }) => ok({ session: session('s9', [round('r9', { input: text })]) }))
    type(controller, '新的草稿')
    await controller.optimize.toggle()
    expect(controller.optimize.state).toMatchObject({ detached: false })
    expect(controller.optimize.state.session?.id).toBe('s9')
  })

  it('会话栏：说明一行，追加输入框只读（已写的还能选中复制），发送、重试停用，复制和应用还能用', async () => {
    const { bridge, controller } = await withSession()
    bridge.handle('optimize.state', () => ok({ session: null }))
    controller.optimize.setFollowup('还没发的追加要求')
    mountPane(controller)
    await act(async () => { await changeDsh(bridge, null) })
    expect(screen.getByText('dsh 已退出或重启，这段对话不能继续。内容仍可复制和应用。')).toBeTruthy()
    const input = screen.getByRole<HTMLTextAreaElement>('textbox')
    expect(input.disabled).toBe(false)
    expect(input.readOnly).toBe(true)
    expect(input.value).toBe('还没发的追加要求')
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '发送' }).disabled).toBe(true)
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '重试' }).disabled).toBe(true)
    expect(screen.getByText('正在写')).toBeTruthy()
  })

  it('已完成的改写稿在断开后仍可复制和应用', async () => {
    const bridge = new FakeBridge()
    const done = session('s1', [round('r1', { status: 'done', input: '原始草稿', reply: '```\n新稿\n```', candidate: '新稿' })])
    bridge.handle('optimize.state', () => ok({ session: done }))
    const controller = await start(bridge)
    type(controller, '原始草稿')
    await changeDsh(bridge, null)
    await controller.optimize.copyCandidate('r1')
    expect(bridge.window.copyText).toHaveBeenCalledWith('新稿')
    await controller.optimize.apply('r1')
    expect(controller.editor.getText()).toBe('新稿')
  })
})
