// 小程序常驻，启动它的一方（终端、冒烟测试）可能早就退出了，stdout、stderr 的管道随之断开。再往里写会在流上触发异步的
// EPIPE 错误；流上没有 error 监听时它会变成未捕获异常。如果异常处理函数又往 stderr 写一行，就会再触发一次 EPIPE，
// 进程陷进「写 → EPIPE → 记日志写 stderr → EPIPE」的循环，既不退出也不干活（2026-11-08 本机端到端测试复现）。
// 所以入口最先挂上 error 监听：管道坏了就不再写，小程序照常运行，日志文件里还有。

export interface StdioGuard {
  /** 写 stderr；管道坏了之后静默丢弃。 */
  writeStderr(text: string): void
}

export function installStdioGuard(streams: { stdout: NodeJS.WritableStream; stderr: NodeJS.WritableStream } = process): StdioGuard {
  let stderrOk = true
  streams.stdout.on('error', () => {})
  streams.stderr.on('error', () => {
    stderrOk = false
  })
  return {
    writeStderr: (text) => {
      if (!stderrOk) return
      try {
        streams.stderr.write(text)
      } catch {
        stderrOk = false
      }
    },
  }
}
