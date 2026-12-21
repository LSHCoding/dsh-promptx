import { describe, expect, it } from 'vitest'
import {
  AGENT_METHODS,
  COMPANION_NOTIFICATION_METHODS,
  COMPANION_REQUEST_METHODS,
  HOST_NOTIFICATION_METHODS,
  HOST_REQUEST_METHODS,
  RENDERER_FORWARDED_METHODS,
  type AgentRequestMethod,
  type CompanionNotificationMethod,
  type CompanionRequestMethod,
  type HostNotificationMethod,
  type HostRequestMethod,
} from '../../src/shared/protocol.ts'

/** 方法表里漏了接口里的方法时，这里的赋值通不过类型检查。 */
type Missing<All, Listed> = Exclude<All, Listed> extends never ? [] : [Exclude<All, Listed>]

describe('protocol method tables', () => {
  it('list every method of the interfaces exactly once', () => {
    const missing: [
      ...Missing<CompanionRequestMethod, typeof COMPANION_REQUEST_METHODS[number]>,
      ...Missing<AgentRequestMethod, typeof AGENT_METHODS[number]>,
      ...Missing<CompanionNotificationMethod, typeof COMPANION_NOTIFICATION_METHODS[number]>,
      ...Missing<HostRequestMethod, typeof HOST_REQUEST_METHODS[number]>,
      ...Missing<HostNotificationMethod, typeof HOST_NOTIFICATION_METHODS[number]>,
    ] = []
    expect(missing).toEqual([])
    const tables = [
      COMPANION_REQUEST_METHODS, AGENT_METHODS, COMPANION_NOTIFICATION_METHODS, HOST_REQUEST_METHODS, HOST_NOTIFICATION_METHODS,
    ]
    for (const table of tables) {
      expect(new Set<string>(table).size).toBe(table.length)
    }
  })

  it('never lets the renderer reach the settings or dsh pages directly', () => {
    for (const method of RENDERER_FORWARDED_METHODS) expect(COMPANION_REQUEST_METHODS).toContain(method)
    expect(RENDERER_FORWARDED_METHODS.filter(method => /^(settings|host)\./.test(method))).toEqual([])
  })
})
