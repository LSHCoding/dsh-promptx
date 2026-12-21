// 首次导入（V0.1.10 design-spec 5.4）：把本 profile 原来存在 dsh 里的设置和两份草稿搬到小程序自己的文件里。
// 在启动小程序之前、确认没有小程序在运行时执行。三个文件各自只在不存在时创建，旧数据不动。
// 任何一份失败都只记警告：旧草稿读不出来时旧文件仍在原处，不能因此让小程序起不来。

import type { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { lstat } from 'node:fs/promises'
import { readLegacyDraft } from '../draft/legacy.ts'
import { createPrivateFile } from '../local/private-file.ts'
import { errnoCode } from '../local/process-utils.ts'
import { draftPath } from '../paths.ts'
import type { HostLogger } from '../services.ts'
import { serializeSettings, settingsPath, type StoredSettings } from '../settings/store.ts'

export interface LegacyImportOptions {
  /** `<dsh 数据目录>/promptx` */
  root: string
  facility: Pick<DomainFacility, 'open'>
  profileHash: string
  /** 旧 Config 里的值，加上现在的 dsh 状态。 */
  settings: () => StoredSettings
  logger: Pick<HostLogger, 'info' | 'warn'>
}

/** 不抛错。 */
export async function importLegacyData(options: LegacyImportOptions): Promise<void> {
  const { root, facility, profileHash, logger } = options
  const draft = (scope: 'main' | 'entry') => async () => {
    const record = await readLegacyDraft(facility, profileHash, scope)
    return record === null ? null : `${JSON.stringify(record)}\n`
  }
  const items: Array<[label: string, file: string, read: () => Promise<string | null>]> = [
    ['settings', settingsPath(root), () => Promise.resolve(serializeSettings(options.settings()))],
    ['draft', draftPath(root, 'main'), draft('main')],
    ['entry draft', draftPath(root, 'entry'), draft('entry')],
  ]
  for (const [label, file, read] of items) {
    try {
      if (!(await isMissing(file))) continue
      const content = await read()
      if (content === null) continue
      await createPrivateFile(file, content)
      logger.info('imported the %s of this profile', label)
    } catch (error) {
      const code = errnoCode(error) ?? 'unknown'
      // 另一个 dsh 刚好也在导入，用它的。
      if (code !== 'EEXIST') logger.warn('cannot import the %s of this profile: %s', label, code)
    }
  }
}

async function isMissing(file: string): Promise<boolean> {
  try {
    await lstat(file)
    return false
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') return true
    throw error
  }
}
