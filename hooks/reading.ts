import type { Pricing } from './pricing'
import type { Reading, Rates } from '../types'
import { ALL_FIELDS } from './fields'
import { priceUsage } from './usage'

/**
 * The shape tag the `reading` atom carries. Bump it whenever the `Reading`
 * contract changes, so a reload does not read an older build's value.
 */
export const READING_SHAPE = 'reading-13'

/** A rate row before anything is typed: editing one field starts from this. */
export const ZERO_RATES: Rates = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }

// Frozen: every update replaces the pieces it changes, so a shared nested
// object would only ever be a mistake waiting to happen.
export const EMPTY: Reading = Object.freeze({
  ttftMs: null,
  tps: null,
  sessionUsd: null,
  turnUsd: null,
  isStreaming: false,
  usage: Object.freeze({}),
  turnUsage: Object.freeze({}),
  pricedBy: 'ledger',
  customUsd: 0,
  updateVersion: null,
  fields: ALL_FIELDS,
  isMenuOpen: false,
  rates: null,
  model: null,
  currency: 'usd',
  exchangeRate: 7.2,
  drafts: Object.freeze({}),
}) as Reading

export function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(ms < 10000 ? 2 : 1)}s`
}

export function rate(tps: number): string {
  return tps >= 100 ? tps.toFixed(0) : tps.toFixed(1)
}

export function money(amount: number, symbol: string): string {
  if (amount === 0) {
    return `${symbol}0.00`
  }

  return amount < 0.1 ? `${symbol}${amount.toFixed(4)}` : `${symbol}${amount.toFixed(2)}`
}

export function count(n: number): string {
  if (n >= 1_000_000) {
    return `${(n / 1_000_000).toFixed(2)}M`
  }

  if (n >= 1_000) {
    return `${(n / 1_000).toFixed(2)}k`
  }

  return `${n}`
}

export function percent(part: number, whole: number): string {
  return whole > 0 ? `${((part / whole) * 100).toFixed(2)}%` : '—'
}

export function turnCost(sessionUsd: number | null, turnStartUsd: number | null): number | null {
  if (sessionUsd === null || turnStartUsd === null) {
    return null
  }

  return Math.max(0, sessionUsd - turnStartUsd)
}

// Who the row's costs are in: the ledger and `pricing.json` are US dollars,
// which the renderer converts with `fx` under `¥`; the menu's rates are typed
// in the chosen currency already and are shown as they are.
export function fxOf(row: Reading): number {
  return row.currency === 'cny' ? row.exchangeRate : 1
}

// A row priced from the plugin's own rates: the figures are in the chosen
// currency, each model's tokens at its own row's rates.
export function priceWith(row: Reading, pricing: Pricing): Reading {
  const sessionUsd = priceUsage(row.usage, pricing)

  return {
    ...row,
    pricedBy: 'custom' as const,
    customUsd: sessionUsd,
    sessionUsd,
    turnUsd: priceUsage(row.turnUsage, pricing),
  }
}
