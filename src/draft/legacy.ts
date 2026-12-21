// 读 V0.1.9 以前存在 dsh 存储里的草稿，只供首次导入（V0.1.10 design-spec 5.4）。只读，旧文件不动。
//
// 每个 profile 一个 layout: 'single' 的存储单元，名字带 profile 名的哈希，里面一张表、一条记录 `current`。
// single 布局遇到损坏、版本不认识、记录不合 schema 时打开就失败，不会当成「没有记录」。

import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import type { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { draftRecordSchema } from '../shared/draft-record.ts'
import type { DraftRecord } from '../shared/types.ts'

/** 存储单元里唯一的一条记录。 */
const RECORD_KEY = 'current'

/**
 * domainTable 的参数类型是 zod 的 ZodType，存储服务在运行时只调用 schema.parse()（V0.1.0 design-spec 4.5）。
 * 记录校验自己写在 shared/draft-record.ts，不为此引入 zod，这里按 zod 的类型交给它。
 */
type DraftSchema = Parameters<typeof domainTable<typeof RECORD_KEY, DraftRecord>>[0]

/** 没有旧草稿时返回 null；读不出来时抛出存储层的错误（信息里有数据目录的路径，调用方只能记它的 code）。 */
export async function readLegacyDraft(
  facility: Pick<DomainFacility, 'open'>, profileHash: string, scope: 'main' | 'entry',
): Promise<DraftRecord | null> {
  const domain = await facility.open(defineDomain({
    name: `${scope === 'entry' ? 'promptx_entry_draft' : 'promptx_draft'}_${profileHash}`,
    version: 1,
    layout: 'single',
    tables: { draft: domainTable<typeof RECORD_KEY, DraftRecord>(draftRecordSchema as unknown as DraftSchema) },
  }))
  try {
    return domain.table('draft').get(RECORD_KEY) ?? null
  } finally {
    await domain.close()
  }
}
