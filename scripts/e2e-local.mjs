// 本机端到端测试（testing-plan 第 5 节，V0.1.10 第 2 节）：在临时 DSH_HOME 里建 promptx-dev profile、装上本仓库、启动 dsh，
// 通过 dsh 的 /api/dsh-promptx/* 路由驱动真实的小程序，跑核心路径并按 N-01 的阈值判定。
// V0.1.10 起小程序常驻、不随 dsh 退出，脚本额外检查：旧草稿和旧设置的首次导入、dsh 退出后小程序仍在并能被认证连接、
// dsh 再启动后连上同一个进程，以及没有碰 ~/Applications 和 ~/Library/LaunchAgents。
// 不碰日常的 ~/.dsh：所有数据都在临时目录里，结束后删除（--keep 保留）。
//
// 用法：pnpm build && node scripts/e2e-local.mjs [--keep]
// 换一个 dsh 版本：加 --dsh <版本>。engines.dsh 覆盖几条版本线，发布前每条都要跑一遍。
// 检查发布包：node scripts/e2e-local.mjs --package /绝对路径/dsh-promptx-<版本>.tgz [--keep]
// 运行时缓存：<仓库>/.smoke-runtime/（和冒烟测试共用），有就复制进临时目录，没有就让插件自己下载。
//
// 小程序是分离启动的，dsh 的进程组信号碰不到它：无论检查是否失败、脚本是否被中断，
// 清理时都按 <DSH_HOME>/promptx/run/companion.json 里的进程号停掉它（先核对命令行里有这个临时目录的 --promptx-companion）。

import { spawn, execFileSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

const PROFILE = 'promptx-dev'
const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const { values } = parseArgs({
  options: {
    keep: { type: 'boolean', default: false },
    package: { type: 'string' },
    dsh: { type: 'string', default: '0.4.0-rc.1' },
  },
})
const DSH = `@deepseek-ai/dsh@${values.dsh}`
const keep = values.keep
const pluginSource = values.package === undefined ? root : resolve(values.package)
const results = []
let failed = false

function check(name, ok, detail = '') {
  results.push({ name, ok, detail })
  if (!ok) failed = true
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`)
}

function npx(args, env) {
  const bin = process.platform === 'win32' ? 'npx.cmd' : 'npx'
  return execFileSync(bin, ['-y', DSH, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', timeout: 600_000 })
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

/** 进程的完整命令行，进程不在时为空串。 */
function commandLine(pid) {
  try {
    return execFileSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' }).trim()
  } catch {
    return ''
  }
}

/** 用户的启动入口目录和开机自启目录：只读它们的清单，用来确认脚本没有往里写。 */
function snapshotUserDirs() {
  const dirs = [join(homedir(), 'Applications'), join(homedir(), 'Library', 'LaunchAgents')]
  return JSON.stringify(dirs.map((dir) => {
    try {
      return [dir, readdirSync(dir).sort().map(name => [name, statSync(join(dir, name)).mtimeMs])]
    } catch {
      return [dir, null]
    }
  }))
}

if (!existsSync(pluginSource)) {
  console.error(`插件安装源不存在 ${pluginSource}`)
  process.exit(2)
}

if (values.package === undefined && (!existsSync(join(root, 'lib', 'index.js')) || !existsSync(join(root, 'lib', 'app', 'main.cjs')))) {
  console.error('缺少构建产物，先运行 pnpm build')
  process.exit(2)
}

const home = mkdtempSync(join(tmpdir(), 'promptx-e2e-'))
const promptxRoot = join(home, 'promptx')
const marker = `--promptx-companion=${promptxRoot}`
// macOS 的临时目录经过符号链接，命令行里可能是解析后的写法。
const realHome = realpathSync(home)
const markers = [marker, `--promptx-companion=${join(realHome, 'promptx')}`]
const env = { ...process.env, DSH_HOME: home }
delete env.DSH_PROMPTX_E2E
let dsh = null
/** 见到过的小程序进程号。清理时逐个核对命令行再结束。 */
const knownPids = new Set()
let cleaned = false

function readDiscoveryPid() {
  try {
    const pid = JSON.parse(readFileSync(join(promptxRoot, 'run', 'companion.json'), 'utf8')).pid
    return Number.isSafeInteger(pid) && pid > 1 ? pid : null
  } catch {
    return null
  }
}

function isOurCompanion(pid) {
  const line = commandLine(pid)
  return line !== '' && markers.some(m => line.includes(m))
}

/** 停掉 dsh 的整个进程组（npx 只是包装），等它退出。 */
async function stopDsh(signal = 'SIGTERM') {
  const proc = dsh
  if (proc === null) return
  dsh = null
  const exited = new Promise(resolve => proc.once('exit', resolve))
  try {
    process.kill(-proc.pid, signal)
  } catch {
    return
  }
  await Promise.race([exited, sleep(15_000)])
  try {
    process.kill(-proc.pid, 'SIGKILL')
  } catch {
    // 进程组已经不在。
  }
}

/** 按进程号停小程序：命令行核对通过才发信号，先 SIGTERM，5 秒后还在再 SIGKILL。 */
async function stopCompanionPid(pid) {
  if (!pidAlive(pid)) return true
  if (!isOurCompanion(pid)) return false
  process.kill(pid, 'SIGTERM')
  const until = Date.now() + 5_000
  while (pidAlive(pid) && Date.now() < until) await sleep(100)
  if (pidAlive(pid)) {
    process.kill(pid, 'SIGKILL')
    await sleep(500)
  }
  return !pidAlive(pid)
}

/** 临时目录里还留着的进程（命令行含这个目录）：Electron 的辅助进程等，只结束它们。 */
function leftoverPids() {
  let table = ''
  try {
    table = execFileSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  } catch {
    return []
  }
  const found = []
  for (const line of table.split('\n')) {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line)
    if (match === null || Number(match[1]) === process.pid) continue
    if (match[2].includes(home) || match[2].includes(realHome)) found.push(Number(match[1]))
  }
  return found
}

async function cleanup() {
  if (cleaned) return
  cleaned = true
  await stopDsh('SIGKILL')
  const discovered = readDiscoveryPid()
  if (discovered !== null) knownPids.add(discovered)
  for (const pid of knownPids) {
    if (!(await stopCompanionPid(pid))) console.error(`没有结束进程 ${pid}（命令行不属于这个临时目录，或结束失败）`)
  }
  for (const pid of leftoverPids()) {
    if (!pidAlive(pid)) continue
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      // 已经退出。
    }
  }
  if (!keep) rmSync(home, { recursive: true, force: true })
}

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, () => {
    console.error(`收到 ${signal}，清理后退出`)
    cleanup().finally(() => process.exit(130))
  })
}

const userDirsBefore = snapshotUserDirs()

/** 启动 dsh，返回 api 和起点时间。每次启动都带 DSH_PROMPTX_E2E，小程序用 e2e 模式。 */
async function startDsh() {
  const spawnedAt = Date.now()
  const bin = process.platform === 'win32' ? 'npx.cmd' : 'npx'
  // npx 只是包装：真正的 dsh 是它的子进程。放进单独的进程组，结束时对整个组发信号，才不会留下 dsh。
  const proc = spawn(bin, ['-y', DSH, '--profile', PROFILE, '--no-open', '--port', '0'], {
    env: { ...env, DSH_PROMPTX_E2E: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  })
  dsh = proc
  proc.once('error', (error) => {
    console.error(`dsh 启动失败：${error.message}`)
  })
  const tokenUrl = await new Promise((resolve, reject) => {
    let buffer = ''
    const timer = setTimeout(() => {
      reject(new Error('120 秒内没有看到 dsh web 的地址'))
    }, 120_000)
    const onData = (chunk) => {
      buffer += chunk.toString()
      const match = /dsh web: (https?:\/\/\S+)/.exec(buffer)
      if (match) {
        clearTimeout(timer)
        resolve(match[1])
      }
    }
    proc.stdout.on('data', onData)
    proc.stderr.on('data', onData)
  })
  // N-01「dsh 启动后到小程序就绪」从 dsh 打印出地址（服务已经起来）开始计时；npx 解析包的时间不算。
  const startedAt = Date.now()
  console.log(`dsh up after ${startedAt - spawnedAt} ms`)
  const origin = new URL(tokenUrl).origin

  // 用带口令的地址换 cookie，之后的请求都带上它。
  const login = await fetch(tokenUrl, { redirect: 'manual' })
  const cookie = login.headers.getSetCookie().map(c => c.split(';')[0]).join('; ')
  const headers = { cookie, origin, 'content-type': 'application/json' }
  const api = async (path, body) => {
    const res = await fetch(`${origin}/api/dsh-promptx/${path}`, body === undefined ? { headers } : { method: 'POST', headers, body: JSON.stringify(body) })
    const text = await res.text()
    if (!res.ok) throw new Error(`${path}: HTTP ${res.status} ${text.slice(0, 200)}`)
    return JSON.parse(text)
  }
  return { api, startedAt }
}

/** 等运行时就绪、小程序已连上。 */
async function waitRunning(api) {
  let status = await api('status?since=-1')
  const deadline = Date.now() + 15 * 60_000
  while (!(status.runtime.state === 'ready' && status.companion.state === 'running') && Date.now() < deadline) {
    if (status.runtime.state === 'failed' || status.companion.state === 'failed') break
    status = await api(`status?since=${status.seq}`)
  }
  if (typeof status.companionPid === 'number') knownPids.add(status.companionPid)
  return status
}

try {
  console.log(`DSH_HOME=${home}  dsh=${values.dsh}`)
  npx(['--profile', PROFILE, '--from-default-profile', 'web', '--dump-config'], env)
  npx(['plugin', '--profile', PROFILE, 'add', pluginSource], env)
  console.log(`installed plugin from ${pluginSource}`)

  // 复制缓存的运行时，避免每次都下载 120 MB。
  const cache = join(root, '.smoke-runtime')
  if (existsSync(cache)) {
    for (const name of readdirSync(cache)) {
      if (existsSync(join(cache, name, '.ready'))) {
        const target = join(home, 'promptx', 'runtime', name)
        mkdirSync(dirname(target), { recursive: true })
        // macOS 上用 ditto 复制，保留 Electron Framework 里的符号链接。
        if (process.platform === 'darwin') execFileSync('/usr/bin/ditto', [join(cache, name), target])
        else cpSync(join(cache, name), target, { recursive: true, verbatimSymlinks: true })
        console.log(`copied cached runtime ${name}`)
      }
    }
  }

  // 0. 第一次启动之前，照 v0.1.9 的存法放好旧草稿和旧设置：
  //    草稿在 dsh 的存储单元 <DSH_HOME>/storages/promptx_draft_<profile 名哈希>.json（single 布局，一条记录 current），
  //    设置在 profile 的 cordis.patch.yml 里 `id: promptx` 那一项的 config。
  const profileHash = createHash('sha256').update(PROFILE, 'utf8').digest('hex').slice(0, 16)
  const legacyMainText = '# 旧版草稿\n\n这份草稿是 v0.1.9 存在 dsh 存储里的。\n'
  const legacyEntryText = '# 旧版条目草稿\n\n独立条目编辑窗口的旧草稿。\n'
  const legacyRecord = text => ({ version: 1, text, selection: { anchor: 3, head: 3 }, binding: null, updatedAt: '2026-12-01T00:00:00.000Z' })
  const legacyUnit = (name, text) => `${JSON.stringify({ unit: { name, version: 1 }, global: null, tables: { draft: { current: legacyRecord(text) } } }, null, 2)}\n`
  const storages = join(home, 'storages')
  mkdirSync(storages, { recursive: true })
  const legacyDraftFile = join(storages, `promptx_draft_${profileHash}.json`)
  const legacyEntryFile = join(storages, `promptx_entry_draft_${profileHash}.json`)
  writeFileSync(legacyDraftFile, legacyUnit(`promptx_draft_${profileHash}`, legacyMainText))
  writeFileSync(legacyEntryFile, legacyUnit(`promptx_entry_draft_${profileHash}`, legacyEntryText))
  const patchFile = join(home, 'profiles', PROFILE, 'cordis.patch.yml')
  const patchOriginal = readFileSync(patchFile, 'utf8')
  const legacyConfig = { convertYen: false, confirmDelete: false, globalShortcut: 'Control+Alt+Shift+F7', optimizeInstruction: 'legacy instruction' }
  const legacyYaml = `- id: promptx\n  config:\n${Object.entries(legacyConfig).map(([key, value]) => `    ${key}: ${JSON.stringify(value)}`).join('\n')}\n`
  writeFileSync(patchFile, /^\[\]\s*$/m.test(patchOriginal) ? patchOriginal.replace(/^\[\]\s*$/m, legacyYaml.trimEnd()) : `${patchOriginal}\n${legacyYaml}`)
  const legacyFiles = [legacyDraftFile, legacyEntryFile, patchFile]
  const legacyBytes = legacyFiles.map(file => readFileSync(file))
  const legacyUnchanged = () => legacyFiles.every((file, index) => existsSync(file) && readFileSync(file).equals(legacyBytes[index]))

  const { api, startedAt } = await startDsh()

  // 1. 运行时就绪、小程序运行、快捷键登记
  let status = await waitRunning(api)
  const readyMs = Date.now() - startedAt
  check('runtime ready', status.runtime.state === 'ready', status.runtime.error?.code ?? '')
  check('companion running', status.companion.state === 'running', status.companion.error?.code ?? '')
  check('dsh start to companion ready <= 3000 ms (cached runtime)', readyMs <= 3000, `${readyMs} ms`)
  // 快捷键的登记结果在握手之后由小程序单独上报，稍等一下。
  const shortcutDeadline = Date.now() + 10_000
  while (status.shortcut === null && Date.now() < shortcutDeadline) status = await api(`status?since=${status.seq}`)
  check('global shortcut registered', status.shortcut?.registered === true, status.shortcut?.error?.code ?? status.shortcut?.warning?.code ?? '')

  // 小程序握手后才加载界面：等界面报告就绪（编辑器挂好、草稿读回）再开始测核心路径。
  const uiDeadline = Date.now() + 15_000
  let ui = await api('e2e', { command: { action: 'state' } })
  while (ui.data?.rendererReady !== true && Date.now() < uiDeadline) {
    await sleep(200)
    ui = await api('e2e', { command: { action: 'state' } })
  }
  check('companion window UI ready', ui.data?.rendererReady === true, JSON.stringify(ui.data?.renderer ?? null))

  // 1a. V0.1.10 首次导入：旧草稿和旧设置进了小程序自己的文件，旧文件逐字节不变。
  // 要在核心路径改动草稿之前看。
  const importedMain = (() => {
    try {
      return JSON.parse(readFileSync(join(promptxRoot, 'drafts', 'main.json'), 'utf8'))
    } catch {
      return null
    }
  })()
  const importedEntry = (() => {
    try {
      return JSON.parse(readFileSync(join(promptxRoot, 'drafts', 'entry.json'), 'utf8'))
    } catch {
      return null
    }
  })()
  const importedSettings = (() => {
    try {
      return JSON.parse(readFileSync(join(promptxRoot, 'settings.json'), 'utf8'))
    } catch {
      return null
    }
  })()
  check('legacy main draft imported into drafts/main.json', importedMain?.text === legacyMainText && importedMain?.version === 1)
  check('legacy entry draft imported into drafts/entry.json', importedEntry?.text === legacyEntryText)
  check('legacy settings imported into settings.json', importedSettings?.version === 1
    && Object.entries(legacyConfig).every(([key, value]) => importedSettings.config?.[key] === value),
  importedSettings === null ? 'no settings.json' : '')
  check('window shows the imported draft', ui.data?.renderer?.textLength === legacyMainText.length, `textLength ${ui.data?.renderer?.textLength}`)
  check('legacy files byte-identical after the first start', legacyUnchanged())
  check('runtimeSource stays in the dsh profile, not in settings.json', importedSettings !== null && !('runtimeSource' in (importedSettings.config ?? {})))
  const launcherDir = join(promptxRoot, 'PromptX for dsh.app')
  check('launcher entry written inside the temp promptx directory', existsSync(join(launcherDir, 'Contents', 'MacOS', 'promptx')) || process.platform !== 'darwin')

  // 2. 核心路径，跑 5 次取中位数
  const text = '# 写作助手\n\n## 要求\n\n- 第一项\n    - 缩进的子项\n\n```\ncode\n```\n'
  const shows = []
  const hides = []
  let focusMissing = 0
  for (let i = 0; i < 5; i++) {
    const r = await api('e2e', { command: { action: 'core-path', text } })
    check(`core path #${i + 1}`, r.ok === true && r.data.clipboardMatches === true && r.data.hidden === true, JSON.stringify(r.data))
    if (typeof r.data.readyMs === 'number') shows.push(r.data.readyMs)
    if (r.data.focused !== true) focusMissing += 1
    if (typeof r.data.copyToHiddenMs === 'number') hides.push(r.data.copyToHiddenMs)
    await sleep(300)
  }
  const median = arr => [...arr].sort((a, b) => a - b)[Math.floor(arr.length / 2)] ?? Infinity
  check('show to editor ready median <= 100 ms', median(shows) <= 100, shows.map(n => n.toFixed(1)).join(', '))
  check('show to editor ready max <= 200 ms', Math.max(...shows) <= 200, shows.map(n => n.toFixed(1)).join(', '))
  if (focusMissing > 0) {
    // 不算失败：新版 macOS 不让没有用户输入事件的后台应用抢键盘焦点，按全局快捷键呼出时的焦点要手工验收。
    console.log(`INFO  keyboard focus not granted to ${focusMissing}/5 script-initiated shows (expected on recent macOS; check the ⌃P path by hand)`)
  }
  check('copy to hidden <= 200 ms', Math.max(...hides) <= 200, hides.join(', '))
  const draftFile = join(promptxRoot, 'drafts', 'main.json')
  await sleep(800)
  check('draft persisted', existsSync(draftFile) && readFileSync(draftFile, 'utf8').includes(JSON.stringify(text).slice(1, 20)), draftFile)

  // 3. 保存到库
  const saved = await api('e2e', { command: { action: 'save-to-library' } })
  check('save to library', saved.ok === true, JSON.stringify(saved.data))
  check('manual fallback and confirmed save <= 500 ms', saved.data.metadataFallback === true && typeof saved.data.ms === 'number' && saved.data.ms <= 500, `${saved.data.ms} ms`)
  if (typeof saved.data.relPath === 'string') {
    const file = readFileSync(join(status.effectiveLibraryDir, saved.data.relPath), 'utf8')
    check('new file has front matter fields', ['id:', 'title:', 'tags:', 'favorite:', 'created:', 'updated:'].every(k => file.includes(`\n${k}`)), saved.data.relPath)
    check('confirmed title and phrase tag are persisted', file.includes('E2E Prompt ') && file.includes('E2E Save'))

    // 主窗口每次独立保存均新建；未改动的前两条必须逐字节保留。
    const snapshots = new Map([[saved.data.relPath, file]])
    for (let index = 0; index < 2; index++) {
      const next = await api('e2e', { command: { action: 'save-to-library' } })
      const relPath = next.data.relPath
      const distinct = next.ok === true && typeof relPath === 'string' && !snapshots.has(relPath)
      check(`main save #${index + 2} creates a distinct entry`, distinct, String(relPath))
      if (distinct) snapshots.set(relPath, readFileSync(join(status.effectiveLibraryDir, relPath), 'utf8'))
    }
    check('earlier entries unchanged after repeated saves', [...snapshots].every(([path, bytes]) => readFileSync(join(status.effectiveLibraryDir, path), 'utf8') === bytes))
    const beforeEdit = await api('e2e', { command: { action: 'state' } })
    check('main draft has no file-update binding', beforeEdit.ok === true && beforeEdit.data.renderer?.boundRelPath === null)

    // 子窗实际加载并请求状态；测试模式模拟编辑，原生manager沿正式保存链只更新指定文件。
    const editedBody = '# 独立条目编辑\n\n修改已有条目，主窗口草稿保持原样。'
    const metadata = { title: '独立条目编辑', tags: ['Entry Editing', '复核'] }
    const edited = await api('e2e', { command: { action: 'edit-entry', relPath: saved.data.relPath, text: editedBody, metadata } })
    const updatedFile = readFileSync(join(status.effectiveLibraryDir, saved.data.relPath), 'utf8')
    check('entry editor loads and edits through its renderer', edited.ok === true && edited.data.windowCreated === true && edited.data.stateRequested === true && edited.data.rendererEchoed === true)
    check('entry editor saves only its target', edited.data.targetRelPath === saved.data.relPath && edited.data.savedBodyMatches === true && updatedFile.endsWith(editedBody))
    check('entry editor saves custom title and phrase tags', edited.data.metadataMatches === true && [metadata.title, ...metadata.tags].every(value => updatedFile.includes(value)))
    const folder = 'E2E Folder'
    mkdirSync(join(status.effectiveLibraryDir, folder))
    const moved = await api('e2e', { command: { action: 'edit-entry', relPath: saved.data.relPath, text: editedBody, folder } })
    const movedPath = `${folder}/${saved.data.relPath}`
    check('entry editor moves the existing entry on a folder-only save', moved.ok === true && moved.data.targetRelPath === movedPath
      && !existsSync(join(status.effectiveLibraryDir, saved.data.relPath)), JSON.stringify(moved.data))
    check('folder-only move preserves file bytes', existsSync(join(status.effectiveLibraryDir, movedPath))
      && readFileSync(join(status.effectiveLibraryDir, movedPath), 'utf8') === updatedFile)
    check('other entries unchanged after entry editing', [...snapshots].filter(([path]) => path !== saved.data.relPath).every(([path, bytes]) => readFileSync(join(status.effectiveLibraryDir, path), 'utf8') === bytes))
    await sleep(800)
    const afterEdit = await api('e2e', { command: { action: 'state' } })
    const mainDraft = JSON.parse(readFileSync(draftFile, 'utf8'))
    check('entry editing preserves the main draft', afterEdit.data.renderer?.textLength === beforeEdit.data.renderer?.textLength && afterEdit.data.renderer?.boundRelPath === null && mainDraft.text === text, JSON.stringify({
      beforeLength: beforeEdit.data.renderer?.textLength,
      afterLength: afterEdit.data.renderer?.textLength,
      boundRelPath: afterEdit.data.renderer?.boundRelPath,
      persistedLength: mainDraft.text.length,
      persistedTextMatches: mainDraft.text === text,
    }))
  }

  // 4. 读取 256 KiB 的条目
  const big = `# 大文件\n\n${'内容'.repeat(256 * 1024 / 6)}\n`
  writeFileSync(join(status.effectiveLibraryDir, 'e2e-256k.md'), big)
  const read = await api('e2e', { command: { action: 'host-read', relPath: 'e2e-256k.md' } })
  check('read 256 KiB <= 300 ms', read.ok === true && read.data.ms <= 300, `${read.data.ms} ms`)

  // 5. 10 万字草稿里插入一个字符到绘制完成
  const typing = await api('e2e', { command: { action: 'typing-latency', size: 100_000 } })
  check('keystroke at 100k chars <= 50 ms', typing.ok === true && typing.data.ms <= 50, `${typing.data.ms} ms`)

  // 6. 全局快捷键和工具栏快捷键由小程序写进 settings.json（不再写 dsh 的 profile），并立即推给小窗。
  const pidBefore = status.companionPid
  const original = status.config.globalShortcut
  const originalChat = status.config.shortcutChat
  const probe = 'Control+Alt+Shift+F9'
  const chatProbe = 'Control+Alt+Shift+F10'
  const update = await api('config', { patch: { globalShortcut: probe, shortcutChat: 'shift+alt+ctrl+f10' } })
  check('config update accepted', update.ok === true, JSON.stringify(update))
  let after = await api('status?since=-1')
  const until = Date.now() + 10_000
  while (after.shortcut?.accelerator !== probe && Date.now() < until) after = await api(`status?since=${after.seq}`)
  check('new shortcut registered live', after.shortcut?.accelerator === probe && after.shortcut.registered === true, after.shortcut?.error?.code ?? '')
  check('companion not restarted by config change', after.companionPid === pidBefore, `${pidBefore} -> ${after.companionPid}`)
  const persisted = JSON.parse(readFileSync(join(promptxRoot, 'settings.json'), 'utf8'))
  check('toolbar shortcut normalized and stored in settings.json', after.config.shortcutChat === chatProbe
    && persisted.config?.shortcutChat === chatProbe && persisted.config?.globalShortcut === probe)
  let shortcutState = await api('e2e', { command: { action: 'state' } })
  const shortcutPushDeadline = Date.now() + 10_000
  while (shortcutState.data?.renderer?.chatShortcut !== chatProbe && Date.now() < shortcutPushDeadline) {
    await sleep(200)
    shortcutState = await api('e2e', { command: { action: 'state' } })
  }
  check('toolbar shortcut applied live in renderer', shortcutState.data?.renderer?.chatShortcut === chatProbe)
  await api('config', { patch: { globalShortcut: original, shortcutChat: originalChat } })

  // 6a. V0.1.6 追加：插件页的「打开 PromptX 设置」经 /companion 的 settings 动作让小程序打开设置窗口。
  const openSettings = await api('companion', { action: 'settings' })
  let settingsState = await api('e2e', { command: { action: 'state' } })
  const settingsDeadline = Date.now() + 5_000
  while (settingsState.data?.settingsVisible !== true && Date.now() < settingsDeadline) {
    await sleep(100)
    settingsState = await api('e2e', { command: { action: 'state' } })
  }
  check('plugin page opens the settings window', openSettings.ok === true && settingsState.data?.settingsVisible === true
    && settingsState.data?.visible === true, JSON.stringify({ ok: openSettings.ok, settingsVisible: settingsState.data?.settingsVisible }))

  // 6b. V0.1.6 设置窗口：真实子窗加载设置页并来取快照，经 settings.update 写入设置文件，小窗再收到新配置。
  // 设置窗口已经开着（上一步），这一步结束时关掉它。
  const yenBefore = (await api('status?since=-1')).config.convertYen
  const settingsRun = await api('e2e', { command: { action: 'settings' } })
  check('settings window loads and requests its state', settingsRun.ok === true && settingsRun.data.windowCreated === true
    && settingsRun.data.stateRequested === true, JSON.stringify(settingsRun.data ?? settingsRun))
  check('settings window writes a setting and puts it back', settingsRun.data?.toggled === true && settingsRun.data?.reverted === true)
  const yenAfter = (await api('status?since=-1')).config.convertYen
  check('settings round trip leaves the settings as they were', yenAfter === yenBefore, `${yenBefore} -> ${yenAfter}`)

  // 7. 用真实 Electron 的布局核对工具栏、空白聊天栏和重启宽度。
  const rendererState = async () => (await api('e2e', { command: { action: 'state' } })).data?.renderer
  const beforeChat = await rendererState()
  check('toolbar fits the editor and chat starts closed', beforeChat?.toolbarInEditor === true && beforeChat.editorWidth > 0 && beforeChat.sessionOpen === false)
  await api('companion', { action: 'show' })
  const chat = await api('e2e', { command: { action: 'toggle-chat' } })
  const withChat = await rendererState()
  check('open chat with an input box before optimizing', chat.ok === true && withChat?.sessionOpen === true
    && withChat.chatComposerReady === true && withChat.editorWidth > 0)

  await api('companion', { action: 'restart' })
  const restartDeadline = Date.now() + 15_000
  let restarted
  do {
    after = await api('status?since=-1')
    if (after.companion.state === 'running' && after.companionPid !== pidBefore) {
      restarted = await rendererState()
      if (restarted?.draftLoaded === true && restarted.editorWidth > 0) break
    }
    await sleep(200)
  } while (Date.now() < restartDeadline)
  check('chat starts closed after restart', restarted?.sessionOpen === false)
  check('editor width preserved across restart', Math.abs(restarted?.editorWidth - withChat?.editorWidth) <= 1,
    `${withChat?.editorWidth} -> ${restarted?.editorWidth}`)
  if (typeof after.companionPid === 'number') knownPids.add(after.companionPid)

  // 8. V0.1.10：dsh 退出后小程序仍在运行，并能被新的认证连接使用。
  const pid = after.companionPid
  check('plugin page restart replaced the companion process', typeof pid === 'number' && pid !== pidBefore && !pidAlive(pidBefore), `${pidBefore} -> ${pid}`)
  check('discovery file points at the running companion', readDiscoveryPid() === pid && isOurCompanion(pid))
  await stopDsh('SIGTERM')
  await sleep(2000)
  check('companion still alive after dsh exits', pidAlive(pid), `pid ${pid}`)
  check('discovery file still present and valid after dsh exits', readDiscoveryPid() === pid && isOurCompanion(pid))

  // 8a. 没有 dsh 时，用认证连接直接使用小程序：草稿、库、e2e state。
  const { connectCompanion } = await import(pathToFileURL(join(root, 'src', 'companion', 'client.ts')).href)
  const quiet = { debug() {}, info() {}, warn() {}, error() {} }
  const discoveryNow = JSON.parse(readFileSync(join(promptxRoot, 'run', 'companion.json'), 'utf8'))
  const token = readFileSync(join(promptxRoot, 'run', 'token'), 'utf8').trim()
  const connect = (tokenValue = token) => connectCompanion({ endpoint: discoveryNow.endpoint, token: tokenValue, hostVersion: 'e2e', profile: PROFILE, attach: () => {}, logger: quiet, timeoutMs: 5_000 })
  const forged = await connect(randomBytes(32).toString('hex')).then(() => true, () => false)
  check('connection with a wrong token is rejected', forged === false)
  let offline = null
  let offlineLength = null
  try {
    offline = await connect()
    check('authenticated connection accepted while dsh is off', offline.app.pid === pid, `pid ${offline.app.pid}`)
    await offline.peer.request('ping', {})
    check('ping works while dsh is off', true)
    // 草稿和库的数据请求在小程序进程里自己处理，不走 socket：用 e2e 命令驱动真实的小窗界面走一遍。
    const offlineText = `# 没有 dsh 时写入\n\n${Date.now()}\n`
    const offlineCore = await offline.peer.request('e2e.run', { action: 'core-path', text: offlineText })
    check('core path works while dsh is off', offlineCore.ok === true && offlineCore.data?.clipboardMatches === true && offlineCore.data?.hidden === true, JSON.stringify(offlineCore.data))
    await sleep(800)
    check('draft written to drafts/main.json while dsh is off', JSON.parse(readFileSync(draftFile, 'utf8')).text === offlineText)
    const offlineSave = await offline.peer.request('e2e.run', { action: 'save-to-library' })
    const libRel = offlineSave.data?.relPath
    const libDir = offline.app.settings.effectiveLibraryDir
    check('library save works while dsh is off', offlineSave.ok === true && typeof libRel === 'string' && existsSync(join(libDir, libRel)), String(libRel))
    const offlineRead = typeof libRel === 'string' ? await offline.peer.request('e2e.run', { action: 'host-read', relPath: libRel }) : null
    check('library read works while dsh is off', offlineRead?.ok === true, JSON.stringify(offlineRead?.data ?? null))
    const offlineState = await offline.peer.request('e2e.run', { action: 'state' })
    check('companion UI still healthy while dsh is off', offlineState.ok === true && offlineState.data?.rendererReady === true && offlineState.data?.renderer?.textLength === offlineText.length)
    offlineLength = offlineText.length
  } catch (error) {
    check('use the companion over an authenticated connection while dsh is off', false, error instanceof Error ? error.message : String(error))
  } finally {
    offline?.close()
  }
  await sleep(500)

  // 8b. dsh 再启动：连上同一个进程，小窗没有重开，state 能用。
  const second = await startDsh()
  const secondStart = Date.now()
  let status2 = await waitRunning(second.api)
  check('dsh connects to the same companion pid after restart', status2.companion.state === 'running' && status2.companionPid === pid, `${pid} -> ${status2.companionPid}`)
  console.log(`INFO  second connect ${Date.now() - secondStart} ms after the dsh address appeared`)
  const state2 = await second.api('e2e', { command: { action: 'state' } })
  check('e2e state works through the reconnected dsh', state2.ok === true && state2.data?.rendererReady === true)
  // 重开的小窗会重新读草稿、丢掉界面状态；这里的内容长度和断开前最后一次一致，窗口还是原来那个（进程号也没变）。
  check('window was not reopened by the reconnect', state2.data?.renderer?.textLength === offlineLength && state2.data?.booted === true,
    JSON.stringify({ expected: offlineLength, after: state2.data?.renderer?.textLength, booted: state2.data?.booted }))
  check('legacy files still byte-identical', legacyUnchanged())

  // 9. 收尾：请小程序退出（update 原因，不会被 dsh 拉起），确认进程消失、run 目录清空。
  await stopDsh('SIGTERM')
  await sleep(1000)
  check('companion still alive after the second dsh exits', pidAlive(pid))
  const closer = await connect()
  try {
    await closer.peer.request('shutdown', { reason: 'update' })
  } catch {
    // 回复之后连接立刻断开也算成功。
  }
  const exitDeadline = Date.now() + 8_000
  while (pidAlive(pid) && Date.now() < exitDeadline) await sleep(100)
  check('companion exits on a shutdown request', !pidAlive(pid), `pid ${pid}`)
  await sleep(500)
  let runLeft = []
  try {
    runLeft = readdirSync(join(promptxRoot, 'run'))
  } catch {
    // 目录不在也算清空。
  }
  check('run directory is empty after the companion exits', runLeft.length === 0, runLeft.join(','))

  check('~/Applications and ~/Library/LaunchAgents untouched', snapshotUserDirs() === userDirsBefore)
} catch (error) {
  check('e2e run', false, error instanceof Error ? error.message : String(error))
} finally {
  await cleanup()
  const left = leftoverPids().filter(pid => pidAlive(pid))
  check('no process left behind', left.length === 0, left.join(','))
  if (!keep) check('temp directory removed', !existsSync(home))
  console.log(`\n${results.filter(r => r.ok).length}/${results.length} checks passed${keep ? `; kept ${home}` : ''}`)
  process.exitCode = failed ? 1 : 0
}
