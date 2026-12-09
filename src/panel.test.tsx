import { assert, mockHost, mount, test } from 'orca/testing'
import type { BalanceState } from './protocol'
import * as panel from './panel'

function makeState(overrides: Partial<BalanceState> = {}): BalanceState {
  return {
    status: 'unconfigured',
    hasApiKey: false,
    report: null,
    error: null,
    updatedAt: null,
    endpoint: 'open.bigmodel.cn',
    lowBalanceThreshold: 10,
    refreshIntervalSeconds: 300,
    secretsProtection: 'os-keyring',
    ...overrides
  }
}

test('panel guides unconfigured user, saves API key, renders balance, and clears key', async () => {
  let current = makeState()
  const host = mockHost({
    requests: {
      'balance.get': () => current,
      'balance.refresh': () => current,
      'apiKey.save': ({ apiKey }) => {
        assert.equal(apiKey, 'abc.xyz')
        current = makeState({
          status: 'ok',
          hasApiKey: true,
          updatedAt: Date.now(),
          report: {
            availableBalance: 100,
            balance: 100,
            rechargeAmount: 100,
            giveAmount: 0,
            totalSpendAmount: 0,
            todaySpendAmount: null,
            frozenBalance: 0,
            creditStatus: 'NOT_OPEN'
          }
        })
        return current
      },
      'apiKey.clear': () => {
        current = makeState()
        return current
      }
    }
  })

  const view = await mount(panel, { host })
  assert.ok(view.find({ text: /尚未配置 BigModel API Key/ }))

  await view.type({ label: 'BigModel 标准 API Key' }, 'abc.xyz')
  await view.press({ text: '保存并刷新' })

  assert.ok(view.find({ text: /可用余额 ¥100\.00/ }))
  assert.ok(view.find({ text: /正常/ }))

  // Worker pushes a low-balance update.
  await view.post(
    'balance.changed',
    makeState({
      status: 'ok',
      hasApiKey: true,
      updatedAt: Date.now(),
      report: {
        availableBalance: 3.25,
        balance: 3.25,
        rechargeAmount: 10,
        giveAmount: 0,
        totalSpendAmount: 6.75,
        todaySpendAmount: 1.5,
        frozenBalance: 0,
        creditStatus: 'NOT_OPEN'
      }
    })
  )
  assert.ok(view.find({ text: /可用余额 ¥3\.25/ }))
  assert.ok(view.find({ text: /余额偏低/ }))

  await view.press({ text: '清除 Key' })
  assert.ok(view.find({ text: /尚未配置 BigModel API Key/ }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])

  await view.unmount()
})
