// Shared panel <-> worker contract and state types for GLM Balance.
export {}

export type BalanceReport = {
  availableBalance: number
  balance: number
  rechargeAmount: number
  giveAmount: number
  totalSpendAmount: number
  todaySpendAmount: number | null
  frozenBalance: number
  creditStatus: string | null
}

export type BalanceStatus = 'unconfigured' | 'ok' | 'error'
export type SecretsProtection = 'os-keyring' | 'unavailable' | 'unknown'

export interface BalanceState {
  status: BalanceStatus
  hasApiKey: boolean
  report: BalanceReport | null
  error: string | null
  updatedAt: number | null
  endpoint: string
  lowBalanceThreshold: number
  refreshIntervalSeconds: number
  secretsProtection: SecretsProtection
}

declare module 'orca' {
  interface PluginRequests {
    /** Reads the latest cached balance state without forcing a network request. */
    'balance.get': { output: BalanceState }
    /** Fetches the latest account report from BigModel now. */
    'balance.refresh': { output: BalanceState }
    /** Validates and saves the API key into Orca encrypted secrets, then refreshes. */
    'apiKey.save': { input: { apiKey: string }; output: BalanceState }
    /** Deletes the saved API key and clears cached balance data. */
    'apiKey.clear': { output: BalanceState }
  }

  interface PluginPanelEvents {
    /** Pushed to open panels whenever balance state or configuration changes. */
    'balance.changed': BalanceState
  }
}
