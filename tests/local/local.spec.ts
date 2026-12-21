// src/local/ 里 Host 和小程序共用的小模块：认证的证明、发现文件、版本号。

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { compareVersions } from '../../src/local/app-build.ts'
import { appProof, hostProof, isSecret, proofMatches, randomSecret } from '../../src/local/auth.ts'
import { isValidEndpoint, PIPE_PREFIX, readDiscovery, readToken, runFiles } from '../../src/local/discovery.ts'

const HEX = '0123456789abcdef'.repeat(2)
const TOKEN = HEX + HEX

let root = ''
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'promptx-local-'))
  mkdirSync(runFiles(root).dir)
})
afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('auth', () => {
  it('keeps the message format both sides agreed on', () => {
    // 固定值：任何一端的计算方法变了，旧版本就再也认证不了、也就没法让它退出。
    expect(appProof(TOKEN, 'a'.repeat(64), 'b'.repeat(64))).toBe('2163c7045f3573301225774b2d9252161a96339d9ef4bf16dc70907cd39570fa')
    expect(hostProof(TOKEN, 'a'.repeat(64), 'b'.repeat(64))).toBe('58dfc98fb51ef74a2907a3d5cd9a3c3750a7454b83aae50c1b11973673981811')
  })

  it('accepts only the exact proof', () => {
    const [host, app] = [randomSecret(), randomSecret()]
    const proof = appProof(TOKEN, host, app)
    expect(proofMatches(proof, proof)).toBe(true)
    for (const wrong of [hostProof(TOKEN, host, app), appProof(TOKEN, app, host), appProof(randomSecret(), host, app), proof.toUpperCase(), proof.slice(2), '', null, 7]) {
      expect(proofMatches(proof, wrong)).toBe(false)
    }
    expect(isSecret(host)).toBe(true)
    expect(randomSecret()).not.toBe(host)
  })
})

describe('discovery', () => {
  it.each([
    ['darwin', `/home/me/.dsh/promptx/run/s-${HEX}.sock`, true],
    ['darwin', '/var/folders/x/T/promptx-aB3dE6/s.sock', true],
    ['darwin', `/home/me/elsewhere/s-${HEX}.sock`, false],
    ['darwin', `run/s-${HEX}.sock`, false],
    ['darwin', `/${'x'.repeat(80)}/run/s-${HEX}.sock`, false],
    ['darwin', '/tmp/s.sock', false],
    ['darwin', `/run/s-${HEX}.sock\0`, false],
    ['darwin', 42, false],
    ['win32', `${PIPE_PREFIX}${HEX}`, true],
    ['win32', `${PIPE_PREFIX}../${HEX}`, false],
    ['win32', `\\\\.\\pipe\\other-${HEX}`, false],
  ])('on %s the endpoint %j is valid: %s', (platform, endpoint, valid) => {
    expect(isValidEndpoint(endpoint, platform)).toBe(valid)
  })

  it('reads the discovery file and ignores fields it does not know', () => {
    const discovery = { version: 1, pid: 4242, endpoint: `/x/run/s-${HEX}.sock` }
    const { discovery: file } = runFiles(root)
    expect(readDiscovery(root, 'darwin')).toBeNull()
    writeFileSync(file, JSON.stringify({ ...discovery, later: true }))
    expect(readDiscovery(root, 'darwin')).toEqual(discovery)
    for (const bad of [{ version: 2 }, { pid: 1 }, { pid: -5 }, { pid: '4242' }, { endpoint: '/etc/passwd' }]) {
      writeFileSync(file, JSON.stringify({ ...discovery, ...bad }))
      expect(readDiscovery(root, 'darwin'), JSON.stringify(bad)).toBeNull()
    }
    for (const text of ['', '{', 'null', '[]']) {
      writeFileSync(file, text)
      expect(readDiscovery(root, 'darwin'), text).toBeNull()
    }
  })

  it('reads the token only when it is well-formed', () => {
    const { token } = runFiles(root)
    expect(readToken(root)).toBeNull()
    writeFileSync(token, `${TOKEN}\n`)
    expect(readToken(root)).toBe(TOKEN)
    writeFileSync(token, 'short')
    expect(readToken(root)).toBeNull()
  })
})

describe('compareVersions', () => {
  it('orders versions the way SemVer does', () => {
    const ordered = ['0.1.9', '0.1.10-rc.1', '0.1.10-rc.2', '0.1.10-rc.10', '0.1.10', '0.2.0', '1.0.0']
    for (let i = 1; i < ordered.length; i++) {
      expect(compareVersions(ordered[i]!, ordered[i - 1]!), ordered[i]).toBeGreaterThan(0)
      expect(compareVersions(ordered[i - 1]!, ordered[i]!), ordered[i]).toBeLessThan(0)
    }
    expect(compareVersions('0.1.10', '0.1.10+build')).toBe(0)
  })
})
