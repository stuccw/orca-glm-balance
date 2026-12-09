import type { BalanceReport, BalanceState } from './protocol'

export const API_KEY_SECRET = 'bigmodel.apiKey'
export const CACHE_STORAGE_KEY = 'balance.cache.v1'
export const STATUS_BAR_ITEM_ID = 'balance'
export const REFRESH_COMMAND_ID = 'glm-balance.refresh'

export const DEFAULT_HOST = 'open.bigmodel.cn'
export const ALLOWED_HOSTS = new Set(['open.bigmodel.cn', 'www.bigmodel.cn'])
export const ACCOUNT_REPORT_PATH = '/api/biz/account/query-customer-account-report'

export const REQUEST_TIMEOUT_MS = 15_000
export const DEFAULT_REFRESH_SECONDS = 300
export const MIN_REFRESH_SECONDS = 30
export const MAX_REFRESH_SECONDS = 86_400
export const DEFAULT_LOW_BALANCE_THRESHOLD = 10

const MAX_STATUS_TEXT_LENGTH = 64
const MAX_TOOLTIP_LENGTH = 256
const MAX_ERROR_LENGTH = 180

export interface PluginConfig {
  endpoint: string
  refreshIntervalSeconds: number
  lowBalanceThreshold: number
}

export type FetchResult =
  | { ok: true; report: BalanceReport; fetchedAt: number }
  | { ok: false; error: string }

function truncate(text: string, maxLength: number): string {
  const singleLine = text.replace(/[\r\n\t]+/g, ' ').trim()
  if (singleLine.length <= maxLength) return singleLine
  return `${singleLine.slice(0, maxLength - 1)}…`
}

/** Validates user-supplied BigModel API key without persisting secrets in errors. */
export function normalizeApiKey(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed || /[\s\r\n\0]/.test(trimmed)) return null
  return trimmed
}

/** Resolves a safe BigModel host from settings, falling back to the default host. */
export function resolveHost(rawHost: unknown): string {
  if (typeof rawHost === 'string' && ALLOWED_HOSTS.has(rawHost)) {
    return rawHost
  }
  return DEFAULT_HOST
}

/** Clamps polling interval from settings into valid bounds. */
export function resolveRefreshSeconds(rawSeconds: unknown): number {
  if (typeof rawSeconds !== 'number' || !Number.isFinite(rawSeconds)) {
    return DEFAULT_REFRESH_SECONDS
  }
  const rounded = Math.round(rawSeconds)
  return Math.min(MAX_REFRESH_SECONDS, Math.max(MIN_REFRESH_SECONDS, rounded))
}

/** Resolves non-negative low-balance warning threshold (0 disables warning tone). */
export function resolveLowBalanceThreshold(rawThreshold: unknown): number {
  if (typeof rawThreshold !== 'number' || !Number.isFinite(rawThreshold) || rawThreshold < 0) {
    return DEFAULT_LOW_BALANCE_THRESHOLD
  }
  return rawThreshold
}

export function buildReportUrl(host: string): string {
  return `https://${resolveHost(host)}${ACCOUNT_REPORT_PATH}`
}

export function redactSecret(message: string, apiKey: string): string {
  if (!apiKey) return message
  const dotIndex = apiKey.indexOf('.')
  let masked = message.replaceAll(apiKey, '[redacted]')
  if (dotIndex > 0 && dotIndex < apiKey.length - 1) {
    masked = masked.replaceAll(apiKey.slice(dotIndex + 1), '[redacted]')
  }
  return masked
}

function asFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

function asRequiredNumber(value: unknown, fallback = 0): number {
  return asFiniteNumber(value) ?? fallback
}

/** Parses BigModel's query-customer-account-report JSON response. */
export function parseAccountReport(payload: unknown): { ok: true; report: BalanceReport } | { ok: false; error: string } {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { ok: false, error: 'BigModel returned an invalid JSON payload' }
  }
  const record = payload as Record<string, unknown>
  const code = asFiniteNumber(record.code)
  const success = record.success === true
  if (!success || code !== 200) {
    const msg = typeof record.msg === 'string' && record.msg.trim() ? record.msg.trim() : `API code ${code ?? 'unknown'}`
    return { ok: false, error: truncate(msg, MAX_ERROR_LENGTH) }
  }

  const data = record.data
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { ok: false, error: 'BigModel response is missing account data' }
  }
  const d = data as Record<string, unknown>
  const availableBalance = asFiniteNumber(d.availableBalance)
  const balance = asFiniteNumber(d.balance)
  if (availableBalance === null && balance === null) {
    return { ok: false, error: 'BigModel response did not include a numeric balance' }
  }

  const resolvedAvailable = availableBalance ?? balance ?? 0
  const resolvedBalance = balance ?? resolvedAvailable

  return {
    ok: true,
    report: {
      availableBalance: resolvedAvailable,
      balance: resolvedBalance,
      rechargeAmount: asRequiredNumber(d.rechargeAmount),
      giveAmount: asRequiredNumber(d.giveAmount),
      totalSpendAmount: asRequiredNumber(d.totalSpendAmount),
      todaySpendAmount: asFiniteNumber(d.todaySpendAmount),
      frozenBalance: asRequiredNumber(d.frozenBalance),
      creditStatus: typeof d.creditStatus === 'string' && d.creditStatus.trim() ? d.creditStatus.trim() : null
    }
  }
}

function combineAbortSignal(externalSignal?: AbortSignal): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('BigModel request timed out')), REQUEST_TIMEOUT_MS)
  const onAbort = () => controller.abort(externalSignal?.reason)
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort(externalSignal.reason)
    } else {
      externalSignal.addEventListener('abort', onAbort, { once: true })
    }
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer)
      externalSignal?.removeEventListener('abort', onAbort)
    }
  }
}

export async function fetchAccountReport(
  apiKey: string,
  host: string,
  externalSignal?: AbortSignal,
  fetchImpl: typeof fetch = fetch
): Promise<FetchResult> {
  const url = buildReportUrl(host)
  const { signal, cleanup } = combineAbortSignal(externalSignal)
  try {
    const response = await fetchImpl(url, {
      method: 'GET',
      redirect: 'error',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: 'application/json',
        'Content-Type': 'application/json'
      },
      signal
    })

    if (!response.ok) {
      let detail = `HTTP ${response.status}`
      try {
        const text = await response.text()
        if (text) {
          const parsed = JSON.parse(text) as Record<string, unknown>
          if (typeof parsed?.msg === 'string' && parsed.msg.trim()) {
            detail = `${detail}: ${parsed.msg.trim()}`
          }
        }
      } catch {
        // Ignore body parse errors on failed HTTP responses.
      }
      return { ok: false, error: truncate(redactSecret(detail, apiKey), MAX_ERROR_LENGTH) }
    }

    let json: unknown
    try {
      json = await response.json()
    } catch {
      return { ok: false, error: 'Could not parse BigModel balance response' }
    }

    const parsed = parseAccountReport(json)
    if (!parsed.ok) {
      return { ok: false, error: truncate(redactSecret(parsed.error, apiKey), MAX_ERROR_LENGTH) }
    }
    return { ok: true, report: parsed.report, fetchedAt: Date.now() }
  } catch (error) {
    const rawMessage = error instanceof Error ? error.message : String(error)
    return { ok: false, error: truncate(redactSecret(rawMessage || 'Network request failed', apiKey), MAX_ERROR_LENGTH) }
  } finally {
    cleanup()
  }
}

export function formatCny(amount: number): string {
  return `¥${amount.toFixed(2)}`
}

export function formatStatusBarParams(state: BalanceState): {
  id: string
  text: string
  icon: 'gauge'
  tone: 'neutral' | 'warning' | 'danger'
  tooltip: string
  visible: boolean
} {
  if (!state.hasApiKey) {
    return {
      id: STATUS_BAR_ITEM_ID,
      text: 'GLM Key?',
      icon: 'gauge',
      tone: 'neutral',
      tooltip: truncate('GLM Balance: 未配置 API Key，请在右侧边栏 GLM Balance 面板中填写', MAX_TOOLTIP_LENGTH),
      visible: true
    }
  }

  if (state.status === 'ok' && state.report) {
    const r = state.report
    const isLow = state.lowBalanceThreshold > 0 && r.availableBalance < state.lowBalanceThreshold
    const todayText = r.todaySpendAmount === null ? '--' : formatCny(r.todaySpendAmount)
    const parts = [
      `可用 ${formatCny(r.availableBalance)}`,
      `余额 ${formatCny(r.balance)}`,
      `充值 ${formatCny(r.rechargeAmount)}`,
      `赠送 ${formatCny(r.giveAmount)}`,
      `今日 ${todayText}`,
      `累计 ${formatCny(r.totalSpendAmount)}`,
      `点击立即刷新`
    ]
    return {
      id: STATUS_BAR_ITEM_ID,
      text: truncate(`GLM ${formatCny(r.availableBalance)}`, MAX_STATUS_TEXT_LENGTH),
      icon: 'gauge',
      tone: isLow ? 'warning' : 'neutral',
      tooltip: truncate(parts.join(' · '), MAX_TOOLTIP_LENGTH),
      visible: true
    }
  }

  if (state.report) {
    return {
      id: STATUS_BAR_ITEM_ID,
      text: truncate(`GLM ${formatCny(state.report.availableBalance)}!`, MAX_STATUS_TEXT_LENGTH),
      icon: 'gauge',
      tone: 'danger',
      tooltip: truncate(`GLM 刷新失败（显示上次缓存）: ${state.error ?? '未知错误'} · 点击重试`, MAX_TOOLTIP_LENGTH),
      visible: true
    }
  }

  return {
    id: STATUS_BAR_ITEM_ID,
    text: 'GLM Err',
    icon: 'gauge',
    tone: 'danger',
    tooltip: truncate(`GLM 查询失败: ${state.error ?? '未知错误'} · 点击重试`, MAX_TOOLTIP_LENGTH),
    visible: true
  }
}
