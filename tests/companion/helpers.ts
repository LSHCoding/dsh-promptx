import { tmpdir } from 'node:os'

/**
 * 放测试数据目录的地方。Unix 域套接字的路径上限只有 104 字节，macOS 的 $TMPDIR 自己就占了一半，
 * 所以用 /tmp；路径超长时的回退另有用例。
 */
export function shortTempParent(): string {
  return process.platform === 'win32' ? tmpdir() : '/tmp'
}

export async function waitFor(condition: () => boolean, label: string, timeoutMs = 12_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}
