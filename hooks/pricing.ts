import type { Rates, StoredPricing, UsageCounts } from '../types'

/**
 * What `pricing.json` holds: a rate row per model, a fallback row, and a
 * multiplier over everything.
 *
 * With no rate row at all, only `multiplier` applies, scaling the engine's
 * `/cost` ledger instead of pricing the responses here.
 */
export type Pricing = {
  /** Multiplies every dollar figure; 1 when the file does not say. */
  multiplier: number
  /** Rate rows by model id. */
  models: Record<string, Rates>
  /** The row a model no key matches is priced at. */
  fallback?: Rates
  /**
   * The unit the file's rows are written in. Absent means US dollars, the
   * historical reading; the band converts them into the chosen currency.
   */
  currency?: 'usd' | 'cny'
}

function isRate(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

export function readRates(raw: unknown): Rates | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return null
  }

  const row = raw as Record<string, unknown>
  const { input, output, cacheRead, cacheWrite } = row

  if (!isRate(input) || !isRate(output) || !isRate(cacheRead) || !isRate(cacheWrite)) {
    return null
  }

  return { input, output, cacheRead, cacheWrite }
}

/**
 * Whether a model id can become a row without rewriting the table's prototype
 * (`{"__proto__": …}` in a file is an object, not a model).
 */
export function isModelKey(name: string): boolean {
  return name !== '__proto__' && name !== 'constructor' && name !== 'prototype'
}

/**
 * Reads the file's value: a malformed object gives null, and a malformed rate
 * row is left out, so one typo costs that model only.
 */
export function parsePricing(raw: unknown): Pricing | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return null
  }

  const file = raw as Record<string, unknown>
  const multiplier = typeof file.multiplier === 'number'
    && Number.isFinite(file.multiplier)
    && file.multiplier > 0
    ? file.multiplier
    : 1

  const models: Record<string, Rates> = {}
  const table = file.models

  if (table !== null && typeof table === 'object' && !Array.isArray(table)) {
    for (const [model, row] of Object.entries(table)) {
      const rates = readRates(row)

      if (rates !== null && isModelKey(model)) {
        models[model] = rates
      }
    }
  }

  const fallback = readRates(file.fallback) ?? undefined
  const currency = file.currency === 'cny' ? 'cny' : 'usd'

  return { multiplier, models, fallback, currency }
}

/** Whether the file prices responses itself, rather than scaling the ledger. */
export function hasRates(pricing: Pricing): boolean {
  return Object.keys(pricing.models).length > 0 || pricing.fallback !== undefined
}

/**
 * The row a model id is priced at: an exact key first (case aside), then the
 * longest key the id contains (`sonnet` of `claude-sonnet-5-5-20260101`), then
 * the fallback; null when nothing matches.
 */
export function ratesFor(pricing: Pricing, model: string): Rates | null {
  const id = model.toLowerCase()
  const exact = Object.keys(pricing.models).find(name => name.toLowerCase() === id)

  if (exact !== undefined) {
    return pricing.models[exact] ?? null
  }

  let best: string | undefined

  for (const name of Object.keys(pricing.models)) {
    const part = name.toLowerCase()

    if (id.includes(part) && (best === undefined || part.length > best.length)) {
      best = name
    }
  }

  if (best !== undefined) {
    return pricing.models[best] ?? null
  }

  return pricing.fallback ?? null
}

/** What a response cost: its four counts at the row's rates, times the multiplier. */
export function costOf(rates: Rates, usage: UsageCounts, multiplier: number): number {
  const perMillion = usage.input_tokens * rates.input
    + usage.output_tokens * rates.output
    + usage.cache_read_input_tokens * rates.cacheRead
    + usage.cache_creation_input_tokens * rates.cacheWrite

  return (perMillion / 1_000_000) * multiplier
}

/**
 * The multiplier that turns the file's rows into `display` currency. The
 * menu's rows are already in that currency; only the file's are converted.
 */
export function factorFor(
  pricing: Pricing | null,
  display: 'usd' | 'cny',
  exchangeRate: number,
): number {
  if (pricing === null) {
    return 1
  }

  const file = pricing.currency ?? 'usd'

  if (file === display) {
    return 1
  }

  return file === 'usd' ? exchangeRate : 1 / exchangeRate
}

function scaleRates(rates: Rates, factor: number): Rates {
  if (factor === 1) {
    return rates
  }

  return {
    input: rates.input * factor,
    output: rates.output * factor,
    cacheRead: rates.cacheRead * factor,
    cacheWrite: rates.cacheWrite * factor,
  }
}

// The file's rows are US dollars, so they are scaled into the row's currency
// before the menu's own rows (already in that currency) are laid over them.
function inCurrency(pricing: Pricing | null, factor: number): Pricing | null {
  if (pricing === null || factor === 1) {
    return pricing
  }

  const models: Record<string, Rates> = {}

  for (const [model, rates] of Object.entries(pricing.models)) {
    if (isModelKey(model)) {
      models[model] = scaleRates(rates, factor)
    }
  }

  return {
    multiplier: pricing.multiplier,
    models,
    fallback: pricing.fallback === undefined ? undefined : scaleRates(pricing.fallback, factor),
  }
}

/**
 * The rows actually in force: the menu's stored rows laid over the file's,
 * with the file's dollar rows scaled into `factor` first. A stored model row
 * wins over the file's matching row; a stored fallback wins over the file's.
 */
export function withRates(pricing: Pricing | null, stored: StoredPricing | null, factor = 1): Pricing | null {
  const file = inCurrency(pricing, factor)

  if (stored === null) {
    return file
  }

  const models = { ...(file?.models ?? {}), ...(stored.models ?? {}) }
  const fallback = stored.fallback ?? file?.fallback

  if (fallback === undefined && Object.keys(models).length === 0) {
    return file
  }

  return { multiplier: file?.multiplier ?? 1, models, fallback }
}
