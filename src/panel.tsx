import {
  atom,
  Badge,
  Button,
  Callout,
  Card,
  EmptyState,
  Field,
  Heading,
  Input,
  KeyValue,
  plugin,
  read,
  RelativeTime,
  Row,
  Separator,
  set,
  Spinner,
  Stack,
  Text,
  type PanelContext
} from 'orca'
import { formatCny } from './bigmodel'
import type { BalanceState } from './protocol'

const balanceState = atom<BalanceState | null>(null)
const apiKeyInput = atom('')
const isRefreshing = atom(false)
const isSavingKey = atom(false)
const actionError = atom<string | null>(null)
const actionSuccess = atom<string | null>(null)

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function statusBadgeInfo(state: BalanceState | null): { label: string; tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger' } {
  if (!state || !state.hasApiKey) {
    return { label: '未配置', tone: 'neutral' }
  }
  if (state.status === 'ok' && state.report) {
    const isLow = state.lowBalanceThreshold > 0 && state.report.availableBalance < state.lowBalanceThreshold
    return isLow ? { label: '余额偏低', tone: 'warning' } : { label: '正常', tone: 'success' }
  }
  if (state.status === 'error') {
    return { label: '查询失败', tone: 'danger' }
  }
  return { label: '就绪', tone: 'accent' }
}

async function loadInitial(): Promise<void> {
  try {
    const next = await plugin.request('balance.get')
    set(balanceState, next)
  } catch (error) {
    set(actionError, getErrorMessage(error))
  }
}

async function refreshNow(): Promise<void> {
  if (read(isRefreshing)) return
  set(isRefreshing, true)
  set(actionError, null)
  set(actionSuccess, null)
  try {
    const next = await plugin.request('balance.refresh')
    set(balanceState, next)
  } catch (error) {
    set(actionError, getErrorMessage(error))
  } finally {
    set(isRefreshing, false)
  }
}

async function saveKey(): Promise<void> {
  if (read(isSavingKey)) return
  const draft = read(apiKeyInput).trim()
  if (!draft) {
    set(actionError, '请输入 BigModel 标准 API Key')
    return
  }
  set(isSavingKey, true)
  set(actionError, null)
  set(actionSuccess, null)
  try {
    const next = await plugin.request('apiKey.save', { apiKey: draft })
    set(balanceState, next)
    set(apiKeyInput, '')
    set(actionSuccess, next.status === 'ok' ? 'API Key 已加密保存并完成刷新' : 'API Key 已加密保存')
  } catch (error) {
    set(actionError, getErrorMessage(error))
  } finally {
    set(isSavingKey, false)
  }
}

async function clearKey(): Promise<void> {
  if (read(isSavingKey)) return
  set(isSavingKey, true)
  set(actionError, null)
  set(actionSuccess, null)
  try {
    const next = await plugin.request('apiKey.clear')
    set(balanceState, next)
    set(apiKeyInput, '')
    set(actionSuccess, '已清除本地保存的 API Key')
  } catch (error) {
    set(actionError, getErrorMessage(error))
  } finally {
    set(isSavingKey, false)
  }
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('balance.changed', (next) => {
      set(balanceState, next)
    })
  )
  void loadInitial()
}

export default function Panel() {
  const state = read(balanceState)
  const draftKey = read(apiKeyInput)
  const refreshing = read(isRefreshing)
  const saving = read(isSavingKey)
  const localError = read(actionError)
  const localSuccess = read(actionSuccess)
  const badge = statusBadgeInfo(state)

  const report = state?.report ?? null
  const isLowBalance =
    !!state &&
    !!report &&
    state.lowBalanceThreshold > 0 &&
    report.availableBalance < state.lowBalanceThreshold

  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Row gap="xs" align="center">
          <Heading>GLM Balance</Heading>
          <Badge tone={badge.tone}>{badge.label}</Badge>
        </Row>
        <Button
          size="xs"
          variant="outline"
          icon="refresh"
          disabled={refreshing || saving || !state?.hasApiKey}
          onPress={refreshNow}
        >
          {refreshing ? '刷新中...' : '刷新'}
        </Button>
      </Row>

      {state?.secretsProtection === 'unavailable' ? (
        <Callout tone="warning" title="系统密钥库不可用" icon="warning">
          当前环境不支持系统级加密凭据存储，API Key 可能无法保存。
        </Callout>
      ) : null}

      {localError ? (
        <Callout tone="danger" title="操作失败" icon="error">
          {localError}
        </Callout>
      ) : null}

      {state?.error ? (
        <Callout tone="danger" title="余额查询失败" icon="error">
          {state.error}
        </Callout>
      ) : null}

      {localSuccess ? (
        <Callout tone="success" icon="check">
          {localSuccess}
        </Callout>
      ) : null}

      {state === null ? (
        <Row gap="xs" align="center">
          <Spinner label="正在读取账户状态" />
          <Text muted size="sm">
            正在读取账户状态...
          </Text>
        </Row>
      ) : !state.hasApiKey ? (
        <EmptyState
          icon="gauge"
          title="尚未配置 BigModel API Key"
          description="在下方粘贴你的智谱开放平台标准 API Key，保存后将在底部状态栏实时展示余额。"
        />
      ) : report ? (
        <Card
          title={`可用余额 ${formatCny(report.availableBalance)}`}
          description={`站点：${state.endpoint} · 每 ${state.refreshIntervalSeconds} 秒自动刷新`}
        >
          <Stack gap="sm">
            {state.updatedAt ? (
              <Row gap="xs" align="center">
                <Text muted size="xs">
                  上次更新：
                </Text>
                <RelativeTime at={state.updatedAt} format="short" muted />
              </Row>
            ) : null}
            <Separator />
            <KeyValue
              label="BigModel 账户明细"
              items={[
                {
                  label: '可用余额',
                  value: formatCny(report.availableBalance),
                  tone: isLowBalance ? 'warning' : 'success'
                },
                { label: '账户余额', value: formatCny(report.balance) },
                { label: '充值金额', value: formatCny(report.rechargeAmount) },
                { label: '赠送金额', value: formatCny(report.giveAmount) },
                {
                  label: '今日消费',
                  value: report.todaySpendAmount === null ? '暂无数据' : formatCny(report.todaySpendAmount)
                },
                { label: '累计消费', value: formatCny(report.totalSpendAmount) },
                { label: '冻结金额', value: formatCny(report.frozenBalance) },
                { label: '信用额度', value: report.creditStatus ?? '未知' }
              ]}
            />
          </Stack>
        </Card>
      ) : (
        <EmptyState
          icon="refresh"
          title="等待首次查询结果"
          description="已保存 API Key，点击右上角「刷新」获取当前余额。"
        />
      )}

      <Card
        title="标准 API Key 配置"
        description="使用 Orca 加密凭据存储于本机，仅向选定的 BigModel 站点发送余额查询请求。"
      >
        <Stack gap="sm">
          <Field
            label="BigModel 标准 API Key"
            description={state?.hasApiKey ? '当前已保存 API Key，输入新 Key 点击保存即可覆盖。' : '支持智谱开放平台（open.bigmodel.cn）标准按量付费 API Key。'}
          >
            <Input
              label="BigModel 标准 API Key"
              labelHidden
              type="password"
              value={draftKey}
              placeholder="粘贴你的 BigModel API Key"
              disabled={saving}
              onChange={(val) => set(apiKeyInput, val)}
              onSubmit={saveKey}
            />
          </Field>
          <Row gap="xs">
            <Button size="xs" disabled={saving || !draftKey.trim()} onPress={saveKey}>
              {saving ? '保存中...' : state?.hasApiKey ? '替换并刷新' : '保存并刷新'}
            </Button>
            {state?.hasApiKey ? (
              <Button size="xs" variant="ghost" tone="danger" disabled={saving} onPress={clearKey}>
                清除 Key
              </Button>
            ) : null}
          </Row>
        </Stack>
      </Card>

      <Text muted size="xs">
        可在 Orca「Settings → Plugins → GLM Balance」中调整刷新间隔、站点域名与低余额提醒阈值。
      </Text>
    </Stack>
  )
}
