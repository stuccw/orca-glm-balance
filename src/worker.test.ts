import { assert, mockHost, mountWorker, test } from 'orca/testing'
import {
  API_KEY_SECRET,
  formatStatusBarParams,
  parseAccountReport,
  REFRESH_COMMAND_ID,
  STATUS_BAR_ITEM_ID
} from './bigmodel'
import * as main from './worker'

function mockFetchJson(status: number, body: unknown): () => void {
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async () =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' }
    })) as typeof fetch
  return () => {
    globalThis.fetch = originalFetch
  }
}

test('parseAccountReport parses valid BigModel response and handles nullable fields', () => {
  const parsed = parseAccountReport({
    code: 200,
    msg: '操作成功',
    success: true,
    data: {
      balance: 100.0,
      rechargeAmount: 100.0,
      giveAmount: 0.0,
      totalSpendAmount: 12.34,
      todaySpendAmount: null,
      availableBalance: 98.5,
      frozenBalance: 1.5,
      creditStatus: 'NOT_OPEN'
    }
  })
  assert.equal(parsed.ok, true)
  if (parsed.ok) {
    assert.equal(parsed.report.availableBalance, 98.5)
    assert.equal(parsed.report.todaySpendAmount, null)
    assert.equal(parsed.report.creditStatus, 'NOT_OPEN')
  }

  const failed = parseAccountReport({ code: 401, success: false, msg: '无效的令牌' })
  assert.deepEqual(failed, { ok: false, error: '无效的令牌' })
})

test('formatStatusBarParams highlights low balance and errors properly', () => {
  const lowBar = formatStatusBarParams({
    status: 'ok',
    hasApiKey: true,
    report: {
      availableBalance: 5.5,
      balance: 5.5,
      rechargeAmount: 10,
      giveAmount: 0,
      totalSpendAmount: 4.5,
      todaySpendAmount: 1.2,
      frozenBalance: 0,
      creditStatus: 'NOT_OPEN'
    },
    error: null,
    updatedAt: 1,
    endpoint: 'open.bigmodel.cn',
    lowBalanceThreshold: 10,
    refreshIntervalSeconds: 300,
    secretsProtection: 'os-keyring'
  })
  assert.equal(lowBar.text, 'GLM ¥5.50')
  assert.equal(lowBar.tone, 'warning')
  assert.equal(lowBar.id, STATUS_BAR_ITEM_ID)
})

test('worker starts unconfigured, saves API key, fetches balance, updates status bar, and clears key', async () => {
  const restoreFetch = mockFetchJson(200, {
    code: 200,
    msg: '操作成功',
    success: true,
    data: {
      balance: 100.0,
      rechargeAmount: 100.0,
      giveAmount: 0.0,
      totalSpendAmount: 0,
      todaySpendAmount: null,
      availableBalance: 100.0,
      frozenBalance: 0,
      creditStatus: 'NOT_OPEN'
    }
  })

  try {
    const host = mockHost()
    const worker = await mountWorker(main, { host })

    const initial = await worker.request('balance.get')
    assert.equal(initial.status, 'unconfigured')
    assert.equal(initial.hasApiKey, false)

    await assert.rejects(() => worker.request('apiKey.save', { apiKey: '   ' }))

    const saved = await worker.request('apiKey.save', { apiKey: 'test-id.test-secret' })
    assert.equal(saved.status, 'ok')
    assert.equal(saved.hasApiKey, true)
    assert.equal(saved.report?.availableBalance, 100)
    assert.equal(host.data().secrets[API_KEY_SECRET], 'test-id.test-secret')

    const statusCalls = host.callsOf('statusBar.update') as Array<{ text?: string; tone?: string }>
    assert.ok(statusCalls.some((c) => c.text === 'GLM ¥100.00' && c.tone === 'neutral'))

    const commandResult = await worker.command(REFRESH_COMMAND_ID)
    assert.equal(commandResult, 'GLM 可用余额: ¥100.00（总余额 ¥100.00）')

    const cleared = await worker.request('apiKey.clear')
    assert.equal(cleared.status, 'unconfigured')
    assert.equal(cleared.hasApiKey, false)
    assert.equal(cleared.report, null)
    assert.equal(host.data().secrets[API_KEY_SECRET], undefined)
    assert.deepEqual(worker.refusals, [])

    await worker.deactivate()
  } finally {
    restoreFetch()
  }
})

test('worker preserves cached balance when subsequent refresh fails', async () => {
  let callCount = 0
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async () => {
    callCount += 1
    if (callCount === 1) {
      return new Response(
        JSON.stringify({
          code: 200,
          msg: '操作成功',
          success: true,
          data: {
            balance: 50,
            rechargeAmount: 50,
            giveAmount: 0,
            totalSpendAmount: 0,
            todaySpendAmount: 0,
            availableBalance: 50,
            frozenBalance: 0,
            creditStatus: 'NOT_OPEN'
          }
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    }
    return new Response(JSON.stringify({ code: 401, msg: 'Token expired', success: false }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' }
    })
  }) as typeof fetch

  try {
    const host = mockHost({ secrets: { [API_KEY_SECRET]: 'id.secret' } })
    const worker = await mountWorker(main, { host })

    const first = await worker.request('balance.get')
    assert.equal(first.status, 'ok')
    assert.equal(first.report?.availableBalance, 50)

    const second = await worker.request('balance.refresh')
    assert.equal(second.status, 'error')
    assert.equal(second.report?.availableBalance, 50)
    assert.match(second.error ?? '', /Token expired/)

    const statusCalls = host.callsOf('statusBar.update') as Array<{ text?: string; tone?: string }>
    assert.equal(statusCalls.at(-1)?.text, 'GLM ¥50.00!')
    assert.equal(statusCalls.at(-1)?.tone, 'danger')
    assert.deepEqual(worker.refusals, [])

    await worker.deactivate()
  } finally {
    globalThis.fetch = originalFetch
  }
})
