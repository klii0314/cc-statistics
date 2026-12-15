import type { Pricing } from './pricing'
import type { Rates, Reading } from '../types'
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

  // A nonzero figure that rounds to 0.0000 would read as free.
  if (amount > 0 && amount < 0.00005) {
    return `<${symbol}0.0001`
  }

  return amount < 0.1 ? `${symbol}${amount.toFixed(4)}` : `${symbol}${amount.toFixed(2)}`
}

export function count(n: number): string {
  // The threshold is where two decimals would round up to 1000 of the unit,
  // so 999,999 reads as 1.00M rather than 1000.00k.
  if (n >= 999_995_000) {
    return `${(n / 1_000_000_000).toFixed(2)}B`
  }

  if (n >= 999_995) {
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

// A terminal cell's approximate width: CJK and emoji take two, a combining
// mark or joiner none, everything else one. `☰` is kept wide to match the
// menu pill it renders as; plain symbols such as `✓` are one cell.
const WIDE = /[☰⺀-鿿豈-﫿぀-ヿ가-힯＀-￯]|\p{Emoji_Presentation}|[\u{1F000}-\u{1FAFF}]/u
const ZERO = /[\u0300-\u036f\u200b-\u200f\ufe00-\ufe0f]|\p{Mn}/u

function charWidth(ch: string): number {
  if (ZERO.test(ch)) {
    return 0
  }

  return WIDE.test(ch) ? 2 : 1
}

/** How many terminal columns a string takes, by the width rules above. */
export function displayWidth(text: string): number {
  let width = 0

  for (const ch of text) {
    width += charWidth(ch)
  }

  return width
}

/**
 * A string cut to fit `columns` display cells, with an ellipsis when it had to
 * be cut. Iterating code points keeps an emoji or a CJK character whole.
 */
export function fitText(text: string, columns: number): string {
  if (columns <= 0) {
    return ''
  }

  if (displayWidth(text) <= columns) {
    return text
  }

  let width = 0
  let out = ''

  for (const ch of text) {
    const w = charWidth(ch)

    if (width + w > columns - 1) {
      break
    }

    out += ch
    width += w
  }

  return `${out}…`
}

/**
 * A rate as a field shows it: six significant digits, so a rate converted
 * into the chosen currency reads as 21.6 rather than 21.599999999999998.
 */
export function formatRate(value: number): string {
  return String(Number(value.toPrecision(6)))
}

// Only the fx draft is independent of the rate fields' model and unit.
function fxOnly(drafts: Reading['drafts']): Reading['drafts'] {
  return drafts.fx === undefined ? {} : { fx: drafts.fx }
}

export function withRateDraft(row: Reading, name: keyof Rates, text: string): Reading {
  const base = row.drafts.model === row.model ? row.drafts : fxOnly(row.drafts)

  return { ...row, drafts: { ...base, [name]: text, model: row.model } }
}

// A partial number cannot be converted safely. On a unit change, show the
// converted saved rates instead of letting Enter save a draft in the wrong unit.
export function withCurrency(row: Reading, currency: Reading['currency']): Reading {
  return row.currency === currency ? row : { ...row, currency, drafts: fxOnly(row.drafts) }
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
