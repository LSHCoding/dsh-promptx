// 小程序自己的数据：Prompt 库、两份草稿、设置（V0.1.10 design-spec 4.3）。只有这个进程读写它们，拿到单实例锁之后才能 load()。
//
// 请求在进程内用一对首尾相接的 RpcPeer 接上 data-handlers.ts：参数检查、错误码、超时和原来经过 Host 时一样，
// app.ts 里发请求的写法也不用变。

import { realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { attachDataHandlers, type DataPeer } from '../../data-handlers.ts'
import { createFileDraft } from '../../draft/file-store.ts'
import { LibraryService } from '../../library/service.ts'
import { draftPath } from '../../paths.ts'
import type { DraftApi } from '../../services.ts'
import { DEFAULT_SHORTCUT, resolveLibraryDir } from '../../settings/location.ts'
import { SettingsStore } from '../../settings/store.ts'
import { checkLibraryRoot, createConfigUpdater, type LocationContext } from '../../settings/update.ts'
import { translate } from '../../shared/i18n/index.ts'
import { DEFAULT_INSTRUCTION } from '../../shared/instructions.ts'
import { DEFAULT_REQUEST_TIMEOUT_MS, type DataRequests } from '../../shared/protocol.ts'
import { RpcPeer } from '../../shared/rpc.ts'
import type { CompanionSettings, HostState } from '../../shared/types.ts'
import type { Locale } from './appearance.ts'
import { errorCode, type CompanionLogger } from './logger.ts'

type NoMethods = Record<never, never>

export interface BackendOptions {
  /** `<dsh 数据目录>/promptx` */
  root: string
  /** 小程序的版本，设置窗口显示用。 */
  version: string
  electronVersion: string
  /** 小窗当前的语言：「未命名 Prompt」按它取。 */
  locale: () => Locale
  logger: CompanionLogger
  /** 设置写入了（设置窗口或 dsh 配置页改的）。libraryChanged：库目录换了，索引已经清掉。 */
  onSettings: (settings: CompanionSettings, libraryChanged: boolean) => void
}

export class Backend {
  readonly #logger: CompanionLogger
  readonly #dshHome: string
  readonly #defaultLibrary: string
  readonly #store: SettingsStore
  readonly #library: LibraryService
  readonly #drafts: DraftApi[]
  readonly #client: RpcPeer<DataRequests, NoMethods, NoMethods, NoMethods>
  readonly #pending = new Set<Promise<unknown>>()

  constructor(options: BackendOptions) {
    const { root } = options
    this.#logger = options.logger
    this.#dshHome = dirname(root)
    this.#defaultLibrary = join(root, 'library')
    this.#store = new SettingsStore(root)
    this.#library = new LibraryService({
      getRoot: () => this.#libraryDir(),
      untitledTitle: () => translate(options.locale(), 'library.untitled'),
      checkRoot: dir => checkLibraryRoot(dir, this.#location()),
      // 扫描跳过的目录要比较 realpath：dsh 数据目录、PromptX 自己的目录、dsh 的技能目录（design-spec 7.4）。
      skipRealpaths: () => {
        const { skillDirs, agentsHome } = this.#store.dsh
        const candidates = [this.#dshHome, root, join(this.#dshHome, 'skills'), ...skillDirs]
        if (agentsHome !== null) candidates.push(join(agentsHome, 'skills'))
        return candidates.flatMap((dir) => {
          try {
            return [realpathSync(dir)]
          } catch {
            return []
          }
        })
      },
      lockDir: join(root, 'locks'),
    })
    const draft = createFileDraft({ file: draftPath(root, 'main') })
    const entryDraft = createFileDraft({ file: draftPath(root, 'entry'), scope: 'entry' })
    this.#drafts = [draft, entryDraft]
    const updateSettings = createConfigUpdater({
      locationContext: () => this.#location(),
      currentConfig: () => this.#store.config,
      platform: process.platform,
      apply: (patch) => {
        const previous = this.#libraryDir()
        this.#store.update(patch)
        const libraryChanged = this.#libraryDir() !== previous
        if (libraryChanged) this.#library.reset()
        options.onSettings(this.settings, libraryChanged)
        return Promise.resolve()
      },
    })

    const server: DataPeer = new RpcPeer({
      send: (message) => {
        this.#client.receive(message)
      },
      defaultTimeoutMs: DEFAULT_REQUEST_TIMEOUT_MS,
      onProblem: (problem) => {
        // problem 是方法名和固定的原因，不含参数。
        this.#logger.warn('data.problem', { problem: problem.replace(/[^A-Za-z0-9_.:/@+-]/g, '_') })
      },
    })
    this.#client = new RpcPeer({
      send: (message) => {
        server.receive(message)
      },
      defaultTimeoutMs: DEFAULT_REQUEST_TIMEOUT_MS,
    })
    attachDataHandlers(server, {
      draft,
      entryDraft,
      library: this.#library,
      getSettings: () => ({
        ...this.settings,
        defaultLibraryDir: this.#defaultLibrary,
        defaultShortcut: DEFAULT_SHORTCUT,
        defaultInstruction: { zh: DEFAULT_INSTRUCTION.zh, en: DEFAULT_INSTRUCTION.en },
        platform: process.platform,
        hostVersion: options.version,
        runtime: { version: options.electronVersion },
      }),
      updateSettings,
    })
  }

  /** 读入设置文件。草稿和库在用到时才读。 */
  load(): void {
    const state = this.#store.load()
    if (state === 'broken' || state === 'unreadable') this.#logger.warn('settings.unreadable', { state })
  }

  get settings(): CompanionSettings {
    return { config: this.#store.config, effectiveLibraryDir: this.#libraryDir() }
  }

  /** 最近一次连着的 dsh 的外观和技能目录。 */
  get dsh(): HostState {
    return this.#store.dsh
  }

  setDsh(state: HostState): void {
    try {
      this.#store.setDsh(state)
    } catch (error) {
      this.#logger.warn('settings.write-failed', { error: errorCode(error) })
    }
  }

  request<M extends keyof DataRequests>(
    method: M, params: DataRequests[M]['params'], options: { timeoutMs?: number } = {},
  ): Promise<DataRequests[M]['result']> {
    const task = this.#client.request(method, params, options)
    const settled = task.then(() => {}, () => {}).finally(() => this.#pending.delete(settled))
    this.#pending.add(settled)
    return task
  }

  hasTitle(title: string): Promise<boolean> {
    return this.#library.hasTitle(title)
  }

  /** 等已经发出的请求做完：退出前不打断写到一半的库文件。 */
  async idle(): Promise<void> {
    await Promise.all(this.#pending)
  }

  /** 进程马上退出：把还没写完的草稿同步写掉。 */
  flushDraftsSync(): void {
    for (const draft of this.#drafts) {
      try {
        draft.flushSync()
      } catch (error) {
        this.#logger.error('draft.final-write-failed', { error: errorCode(error) })
      }
    }
  }

  #libraryDir(): string {
    return resolveLibraryDir(this.#store.config.libraryDir, { dshHome: this.#dshHome, defaultLibrary: this.#defaultLibrary })
  }

  #location(): LocationContext {
    const { skillDirs, agentsHome } = this.#store.dsh
    return {
      dshHome: this.#dshHome, defaultLibrary: this.#defaultLibrary, extraSkillDirs: skillDirs, agentsHome: agentsHome ?? undefined,
    }
  }
}
