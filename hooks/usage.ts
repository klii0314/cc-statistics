import type { Tokens, UsageCounts, UsageTable } from '../types'
import type { Pricing } from './pricing'
import { costOf, isModelKey, ratesFor } from './pricing'

/** A model's counts before anything was answered over it. */
export const NO_COUNTS: UsageCounts = {
  input_tokens: 0,
  output_tokens: 0,
  cache_read_input_tokens: 0,
  cache_creation_input_tokens: 0,
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

/** One row's four counts, or null when any is missing or not a count. */
export function readCounts(raw: unknown): UsageCounts | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return null
  }

  const row = raw as Record<string, unknown>
  const { input_tokens, output_tokens, cache_read_input_tokens, cache_creation_input_tokens } = row

  if (!isCount(input_tokens)
    || !isCount(output_tokens)
    || !isCount(cache_read_input_tokens)
    || !isCount(cache_creation_input_tokens)) {
    return null
  }

  return { input_tokens, output_tokens, cache_read_input_tokens, cache_creation_input_tokens }
}

/** A stored table: a row per model id; a malformed row is left out. */
export function readTable(raw: unknown): UsageTable | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return null
  }

  const table: UsageTable = {}

  for (const [model, row] of Object.entries(raw)) {
    const counts = readCounts(row)

    if (counts !== null && isModelKey(model)) {
      table[model] = counts
    }
  }

  return table
}

/**
 * One response's counts, added to its own model's row. A model id that cannot
 * be a row's key (`__proto__`) is left out: reading it would take the table's
 * prototype for the row and turn every count into NaN.
 */
export function addUsage(table: UsageTable, usage: UsageCounts & { model: string }): UsageTable {
  if (!isModelKey(usage.model)) {
    return table
  }

  // Only an own row is a previous count: an inherited name would read a
  // function off the prototype and make every sum NaN.
  const own = Object.prototype.hasOwnProperty.call(table, usage.model)
    ? table[usage.model]
    : undefined
  const prev = own ?? NO_COUNTS
  // A relay may omit a count it does not know; a missing or malformed field
  // adds nothing rather than turning the whole row into NaN.
  const added = (value: number | undefined): number => (isCount(value) ? value : 0)

  return {
    ...table,
    [usage.model]: {
      input_tokens: prev.input_tokens + added(usage.input_tokens),
      output_tokens: prev.output_tokens + added(usage.output_tokens),
      cache_read_input_tokens: prev.cache_read_input_tokens + added(usage.cache_read_input_tokens),
      cache_creation_input_tokens: prev.cache_creation_input_tokens + added(usage.cache_creation_input_tokens),
    },
  }
}

/** Two tables' counts added together, model by model. */
export function mergeTables(a: UsageTable, b: UsageTable): UsageTable {
  let merged = a

  for (const [model, counts] of Object.entries(b)) {
    merged = addUsage(merged, { model, ...counts })
  }

  return merged
}

/** The display totals: prompt tokens of every kind, the cached part, output. */
export function totalsOf(table: UsageTable): Tokens {
  let input = 0
  let cached = 0
  let output = 0

  for (const counts of Object.values(table)) {
    input += counts.input_tokens + counts.cache_read_input_tokens + counts.cache_creation_input_tokens
    cached += counts.cache_read_input_tokens
    output += counts.output_tokens
  }

  return { input, cached, output }
}

/**
 * Every model's counts at its own row's rates, cache writes included; a model
 * no row matches costs zero (the caller logs that once).
 */
export function priceUsage(table: UsageTable, pricing: Pricing): number {
  let usd = 0

  for (const [model, counts] of Object.entries(table)) {
    const rates = ratesFor(pricing, model)

    if (rates !== null) {
      usd += costOf(rates, counts, pricing.multiplier)
    }
  }

  return usd
}

// CJK scripts run near one token per character; other text near four
// characters per token. The live estimate weights each character accordingly.
const CJK = /[⺀-鿿豈-﫿぀-ヿ가-힯＀-￯]/

/** A rough token count of streamed text, for the live TPS estimate. */
export function estimateTokens(text: string): number {
  let tokens = 0

  for (const ch of text) {
    tokens += CJK.test(ch) ? 1 : 0.25
  }

  return tokens
}

/**
 * An older save's three totals, folded into one model's row: the cache-written
 * part was not kept then, so it rides the input rate.
 */
export function legacyTable(tokens: Tokens, model: string | null): UsageTable {
  // An older save named no model when it could not, and a hand-edited one may
  // hold a key that would rewrite the table's prototype: both fold into
  // `unknown` rather than becoming a row nothing can read.
  const key = model !== null && isModelKey(model) ? model : 'unknown'

  return {
    [key]: {
      input_tokens: Math.max(0, tokens.input - tokens.cached),
      output_tokens: tokens.output,
      cache_read_input_tokens: tokens.cached,
      cache_creation_input_tokens: 0,
    },
  }
}