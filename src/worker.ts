import type { OrcaWorkerApi } from 'orca/worker'
import {
  API_KEY_SECRET,
  CACHE_STORAGE_KEY,
  DEFAULT_HOST,
  DEFAULT_LOW_BALANCE_THRESHOLD,
  DEFAULT_REFRESH_SECONDS,
  fetchAccountReport,
  formatCny,
  formatStatusBarParams,
  normalizeApiKey,
  REFRESH_COMMAND_ID,
  resolveHost,
  resolveLowBalanceThreshold,
  resolveRefreshSeconds,
  type PluginConfig
} from './bigmodel'
import type { BalanceReport, BalanceState, SecretsProtection } from './protocol'

interface CachedBalance {
  report: BalanceReport
  updatedAt: number
  endpoint: string
}

function makeHostError(code: 'invalid_params' | 'action_failed', message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code })
}

function isCachedBalance(value: unknown): value is CachedBalance {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return (
    typeof record.updatedAt === 'number' &&
    Number.isFinite(record.updatedAt) &&
    typeof record.endpoint === 'string' &&
    !!record.report &&
    typeof record.report === 'object'
  )
}

function defaultState(): BalanceState {
  return {
    status: 'unconfigured',
    hasApiKey: false,
    report: null,
    error: null,
    updatedAt: null,
    endpoint: DEFAULT_HOST,
    lowBalanceThreshold: DEFAULT_LOW_BALANCE_THRESHOLD,
    refreshIntervalSeconds: DEFAULT_REFRESH_SECONDS,
    secretsProtection: 'unknown'
  }
}

let activeStop: (() => void) | null = null

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  // Ensure any leftover timer/request from a prior hot-reload is stopped.
  activeStop?.()

  let disposed = false
  let generation = 0
  let pollTimer: ReturnType<typeof setTimeout> | null = null
  let activeFetchController: AbortController | null = null
  let inFlightRefresh: Promise<BalanceState> | null = null
  let state: BalanceState = defaultState()

  function clearPollTimer(): void {
    if (pollTimer !== null) {
      clearTimeout(pollTimer)
      pollTimer = null
    }
  }

  function abortInFlightFetch(): void {
    if (activeFetchController) {
      activeFetchController.abort(new Error('Superseded by newer request'))
      activeFetchController = null
    }
  }

  function scheduleNextPoll(): void {
    clearPollTimer()
    if (disposed || !state.hasApiKey) return
    const delayMs = state.refreshIntervalSeconds * 1000
    const handle = setTimeout(() => {
      pollTimer = null
      if (!disposed) {
        void refreshBalance()
      }
    }, delayMs)
    if (typeof handle === 'object' && handle !== null && 'unref' in handle) {
      const maybeTimer = handle as { unref?: () => void }
      maybeTimer.unref?.()
    }
    pollTimer = handle
  }

  async function readConfig(): Promise<PluginConfig> {
    try {
      const settings = await orca.settings.get()
      return {
        endpoint: resolveHost(settings.endpoint),
        refreshIntervalSeconds: resolveRefreshSeconds(settings.refreshIntervalSeconds),
        lowBalanceThreshold: resolveLowBalanceThreshold(settings.lowBalanceThreshold)
      }
    } catch {
      return {
        endpoint: DEFAULT_HOST,
        refreshIntervalSeconds: DEFAULT_REFRESH_SECONDS,
        lowBalanceThreshold: DEFAULT_LOW_BALANCE_THRESHOLD
      }
    }
  }

  async function readSecretsProtection(): Promise<SecretsProtection> {
    if (!orca.host.has('secrets.protection')) return 'unknown'
    try {
      const res = await orca.host.call('secrets.protection')
      return res.status === 'os-keyring' || res.status === 'unavailable' ? res.status : 'unknown'
    } catch {
      return 'unknown'
    }
  }

  async function syncStatusBar(): Promise<void> {
    if (disposed || !orca.host.has('statusBar.update')) return
    try {
      await orca.host.call('statusBar.update', formatStatusBarParams(state))
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      orca.log(`statusBar.update skipped: ${msg}`)
    }
  }

  async function publishState(next: BalanceState): Promise<BalanceState> {
    state = next
    if (!disposed) {
      orca.panels.post('balance.changed', state)
      await syncStatusBar()
    }
    return state
  }

  async function loadInitialState(): Promise<void> {
    const [config, secretsProtection, rawKey, cached] = await Promise.all([
      readConfig(),
      readSecretsProtection(),
      orca.secrets.get(API_KEY_SECRET).catch(() => null),
      orca.storage.get(CACHE_STORAGE_KEY).catch(() => null)
    ])

    if (disposed) return

    const apiKey = rawKey ? normalizeApiKey(rawKey) : null
    const hasApiKey = apiKey !== null
    const validCache = isCachedBalance(cached) && cached.endpoint === config.endpoint ? cached : null

    await publishState({
      status: hasApiKey ? (validCache ? 'ok' : 'unconfigured') : 'unconfigured',
      hasApiKey,
      report: hasApiKey && validCache ? validCache.report : null,
      error: null,
      updatedAt: hasApiKey && validCache ? validCache.updatedAt : null,
      endpoint: config.endpoint,
      lowBalanceThreshold: config.lowBalanceThreshold,
      refreshIntervalSeconds: config.refreshIntervalSeconds,
      secretsProtection
    })

    if (hasApiKey) {
      await refreshBalance()
    }
  }

  async function refreshBalance(externalSignal?: AbortSignal): Promise<BalanceState> {
    if (inFlightRefresh) {
      return inFlightRefresh
    }

    const myGeneration = generation
    const task = (async (): Promise<BalanceState> => {
      const [config, rawKey] = await Promise.all([
        readConfig(),
        orca.secrets.get(API_KEY_SECRET).catch(() => null)
      ])
      if (disposed || myGeneration !== generation) return state

      const apiKey = rawKey ? normalizeApiKey(rawKey) : null
      if (!apiKey) {
        clearPollTimer()
        await orca.storage.delete(CACHE_STORAGE_KEY).catch(() => void 0)
        return publishState({
          ...state,
          status: 'unconfigured',
          hasApiKey: false,
          report: null,
          error: null,
          updatedAt: null,
          ...config
        })
      }

      abortInFlightFetch()
      const controller = new AbortController()
      activeFetchController = controller
      const onExternalAbort = () => controller.abort(externalSignal?.reason)
      if (externalSignal) {
        if (externalSignal.aborted) {
          controller.abort(externalSignal.reason)
        } else {
          externalSignal.addEventListener('abort', onExternalAbort, { once: true })
        }
      }

      try {
        const result = await fetchAccountReport(apiKey, config.endpoint, controller.signal)
        if (disposed || myGeneration !== generation) return state

        if (result.ok) {
          const cachedPayload = {
            report: { ...result.report },
            updatedAt: result.fetchedAt,
            endpoint: config.endpoint
          }
          await orca.storage.set(CACHE_STORAGE_KEY, cachedPayload).catch(() => void 0)

          const updated = await publishState({
            ...state,
            status: 'ok',
            hasApiKey: true,
            report: result.report,
            error: null,
            updatedAt: result.fetchedAt,
            ...config
          })
          scheduleNextPoll()
          return updated
        }

        const errored = await publishState({
          ...state,
          status: 'error',
          hasApiKey: true,
          error: result.error,
          ...config
        })
        scheduleNextPoll()
        return errored
      } finally {
        externalSignal?.removeEventListener('abort', onExternalAbort)
        if (activeFetchController === controller) {
          activeFetchController = null
        }
      }
    })()

    inFlightRefresh = task
    try {
      return await task
    } finally {
      if (inFlightRefresh === task) {
        inFlightRefresh = null
      }
    }
  }

  const disposables = [
    orca.panels.handle('balance.get', async () => state),

    orca.panels.handle('balance.refresh', async (_input, context) => {
      return refreshBalance(context.signal)
    }),

    orca.panels.handle('apiKey.save', async (input, context) => {
      const apiKey = typeof input?.apiKey === 'string' ? normalizeApiKey(input.apiKey) : null
      if (!apiKey) {
        throw makeHostError('invalid_params', '请输入有效的 BigModel API Key（不能为空且不能包含换行或空格）')
      }
      generation += 1
      abortInFlightFetch()
      inFlightRefresh = null
      try {
        await orca.secrets.set(API_KEY_SECRET, apiKey)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        throw makeHostError('action_failed', `无法保存 API Key 到系统密钥库: ${message}`)
      }
      await orca.storage.delete(CACHE_STORAGE_KEY).catch(() => void 0)
      state = {
        ...state,
        hasApiKey: true,
        report: null,
        error: null,
        updatedAt: null
      }
      return refreshBalance(context.signal)
    }),

    orca.panels.handle('apiKey.clear', async () => {
      generation += 1
      abortInFlightFetch()
      inFlightRefresh = null
      clearPollTimer()
      await Promise.all([
        orca.secrets.delete(API_KEY_SECRET).catch(() => void 0),
        orca.storage.delete(CACHE_STORAGE_KEY).catch(() => void 0)
      ])
      return publishState({
        ...state,
        status: 'unconfigured',
        hasApiKey: false,
        report: null,
        error: null,
        updatedAt: null
      })
    }),

    orca.commands.register(REFRESH_COMMAND_ID, async (_args, context) => {
      const next = await refreshBalance(context.signal)
      if (!next.hasApiKey) {
        return '尚未配置 BigModel API Key，请在右侧边栏 GLM Balance 面板中保存 Key。'
      }
      if (next.status === 'ok' && next.report) {
        return `GLM 可用余额: ${formatCny(next.report.availableBalance)}（总余额 ${formatCny(next.report.balance)}）`
      }
      return `GLM 余额查询失败: ${next.error ?? '未知错误'}`
    }),

    orca.settings.onDidChange(async ({ key }) => {
      if (disposed) return
      const config = await readConfig()
      if (disposed) return
      const endpointChanged = config.endpoint !== state.endpoint
      state = { ...state, ...config }
      if (endpointChanged && state.hasApiKey) {
        await orca.storage.delete(CACHE_STORAGE_KEY).catch(() => void 0)
        state = { ...state, report: null, updatedAt: null }
        await refreshBalance()
      } else {
        await publishState(state)
        if (key === 'refreshIntervalSeconds') {
          scheduleNextPoll()
        }
      }
    })
  ]

  activeStop = () => {
    disposed = true
    generation += 1
    clearPollTimer()
    abortInFlightFetch()
    for (const d of disposables) {
      d.dispose()
    }
  }

  await loadInitialState()
}

export async function deactivate(): Promise<void> {
  activeStop?.()
  activeStop = null
}
