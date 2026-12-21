// Host 和小程序之间双向认证的证明（V0.1.10 design-spec 3）。口令每次启动重新生成，写在只有本人能读的文件里，从不上通道；
// 两端各出一个随机数，用口令算 HMAC 证明自己读得到它。口令、随机数、证明一律不写日志。
//
// 密钥是口令文件里的十六进制文本本身（按 UTF-8 取字节），不先解码成 32 字节：两端只要有一端「顺手」解码了，证明就永远对不上。

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

const HEX_64 = /^[0-9a-f]{64}$/

/** 32 字节随机数的十六进制，口令和随机数都用它。 */
export function randomSecret(): string {
  return randomBytes(32).toString('hex')
}

/** 口令、随机数、证明都是 64 位小写十六进制。 */
export function isSecret(value: unknown): value is string {
  return typeof value === 'string' && HEX_64.test(value)
}

/** 小程序的证明：Host 核对通过之后才信任这条连接。 */
export function appProof(token: string, hostNonce: string, appNonce: string): string {
  return hmac(token, `promptx-app\n${hostNonce}\n${appNonce}`)
}

/** Host 的证明。随机数的顺序和前缀都与 appProof 不同，对方不能把收到的证明原样发回来。 */
export function hostProof(token: string, hostNonce: string, appNonce: string): string {
  return hmac(token, `promptx-host\n${appNonce}\n${hostNonce}`)
}

/** 常数时间比较。actual 来自对方，格式不对时直接不等（timingSafeEqual 要求等长）。 */
export function proofMatches(expected: string, actual: unknown): boolean {
  return isSecret(actual) && timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(actual, 'hex'))
}

function hmac(token: string, message: string): string {
  return createHmac('sha256', token).update(message).digest('hex')
}
