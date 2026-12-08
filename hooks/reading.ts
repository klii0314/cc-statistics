import type { Pricing } from './pricing'
import type { Reading } from '../types'
import { ALL_FIELDS } from './fields'
import { priceUsage } from './usage'

/**
 * The shape tag the `reading` atom carries. Bump it whenever the `Reading`
 * contract changes, so a reload does not read an older build's value.
 */
export const READING_SHAPE = 'reading-15'

// Frozen: every update replaces the pieces it changes, so a shared nested
// object would only ever be a mistake waiting to happen.
export const EMPTY: Reading = Object.freeze({
  ttftMs: null,
  tps: null,
  sessionCost: null,
  turnCost: null,
  isStreaming: false,
  usage: Object.freeze({}),
  turnUsage: Object.freeze({}),
  pricedBy: 'ledger',
  updateVersion: null,
  isUpdating: false,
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

// No Claude model answers faster than this. A faster figure means the tokens
// did not arrive over the measured window — the reply came in one burst, as
// the engine's non-streaming fallback and a proxy buffering the events both
// deliver it — not that the model was that quick.
export const PLAUSIBLE_TPS = 600

/**
 * Output speed over the streamed window, or over the whole request when that
 * window cannot be trusted: a reply handed over in one burst was generated
 * before its first chunk reached the hook, so timing it would divide a whole
 * reply by the few milliseconds the burst took.
 */
export function speedOf(
  outputTokens: number | null,
  streamMs: number | null,
  requestMs: number,
): number | null {
  if (outputTokens === null || requestMs <= 0) {
    return null
  }

  const streamed = streamMs !== null
    && streamMs > 0
    && outputTokens / (streamMs / 1000) <= PLAUSIBLE_TPS
  const windowMs = streamed ? streamMs : requestMs

  return windowMs > 0 ? outputTokens / (windowMs / 1000) : null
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

/**
 * A rate as a field shows it: six significant digits, so a rate converted
 * into the chosen currency reads as 21.6 rather than 21.599999999999998.
 */
export function formatRate(value: number): string {
  return String(Number(value.toPrecision(6)))
}

/** What a turn cost on the ledger: what the session gained, never less than zero. */
export function turnDelta(sessionUsd: number | null, turnStartUsd: number | null): number | null {
  if (sessionUsd === null || turnStartUsd === null) {
    return null
  }

  return Math.max(0, sessionUsd - turnStartUsd)
}

// A row priced from the plugin's own rates: the figures are in the chosen
// currency, each model's tokens at its own row's rates.
export function priceWith(row: Reading, pricing: Pricing): Reading {
  const sessionCost = priceUsage(row.usage, pricing)

  return {
    ...row,
    pricedBy: 'custom' as const,
    sessionCost,
    turnCost: priceUsage(row.turnUsage, pricing),
  }
}
