import type { Rates, StoredPricing, UsageCounts } from '../types'
import { hashText } from './keys'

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

/** A rate row before anything is typed: a field no row gives costs nothing. */
const ZERO_RATES: Rates = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }

const RATE_NAMES = ['input', 'output', 'cacheRead', 'cacheWrite'] as const

function isRate(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

/**
 * The rate fields a row names: every field it names must be a rate, and it
 * must name at least one. Null when a field is malformed or none is there, so
 * one typo costs that row only.
 */
export function readRateFields(raw: unknown): Partial<Rates> | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return null
  }

  const row = raw as Record<string, unknown>
  const fields: Partial<Rates> = {}
  let named = 0

  for (const name of RATE_NAMES) {
    const value = row[name]

    if (value === undefined) {
      continue
    }

    if (!isRate(value)) {
      return null
    }

    fields[name] = value
    named += 1
  }

  return named > 0 ? fields : null
}

/** A full row: all four fields, each a rate. */
export function readRates(raw: unknown): Rates | null {
  const fields = readRateFields(raw)

  if (fields === null) {
    return null
  }

  const { input, output, cacheRead, cacheWrite } = fields

  return input !== undefined && output !== undefined && cacheRead !== undefined && cacheWrite !== undefined
    ? { input, output, cacheRead, cacheWrite }
    : null
}

/**
 * Whether a model id can become a row without rewriting the table's prototype
 * (`{"__proto__": …}` in a file is an object, not a model), and whether it can
 * name anything at all (an empty key is contained in every id).
 */
export function isModelKey(name: string): boolean {
  return typeof name === 'string'
    && name !== ''
    && name.length <= 256
    // A newline, escape sequence or bidi control would break the band's line,
    // reorder it, or forge a log line; no real model id needs one.
    && !/[\u0000-\u001f\u007f-\u009f]/.test(name)
    && !/\p{Cf}/u.test(name)
    && name !== 'prototype'
    // Every inherited Object name (`toString`, `valueOf`, `__proto__`, …)
    // would read a function from the prototype instead of a row of counts.
    && !(name in Object.prototype)
}

/**
 * A model id fit to be a row key and a label: missing or unusable ids fall
 * back to `unknown`, control and escape sequences are removed, and a very long
 * id is shortened with a hash so two long ids cannot collapse into one row.
 */
export function safeModelId(raw: unknown): string {
  if (typeof raw !== 'string') {
    return 'unknown'
  }

  const cleaned = raw
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, '')
    .replace(/\p{Cf}/gu, '')
    .trim()

  if (!isModelKey(cleaned)) {
    return 'unknown'
  }

  if (cleaned.length <= 128) {
    return cleaned
  }

  const head = [...cleaned].slice(0, 96).join('')

  return `${head}~${hashText(cleaned).slice(0, 8)}`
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
  // A hand-written file may celebrate its unit (`CNY`, `Cny `): read those as
  // what they mean. Anything else still reads as dollars, as it always has.
  const rawCurrency = typeof file.currency === 'string' ? file.currency.trim().toLowerCase() : ''
  const currency = rawCurrency === 'cny' ? 'cny' : 'usd'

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
  let bestPart = ''

  for (const name of Object.keys(pricing.models)) {
    const part = name.toLowerCase()

    if (id.includes(part) && (
      best === undefined
      || part.length > bestPart.length
      || (part.length === bestPart.length && part.localeCompare(bestPart) < 0)
    )) {
      best = name
      bestPart = part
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

/** The factor that turns a figure in `from` into `display` at the exchange rate. */
export function factorBetween(from: 'usd' | 'cny', display: 'usd' | 'cny', exchangeRate: number): number {
  if (from === display || !Number.isFinite(exchangeRate) || exchangeRate <= 0) {
    return 1
  }

  return from === 'usd' ? exchangeRate : 1 / exchangeRate
}

/**
 * The multiplier that turns the file's rows into `display` currency.
 */
export function factorFor(
  pricing: Pricing | null,
  display: 'usd' | 'cny',
  exchangeRate: number,
): number {
  return pricing === null ? 1 : factorBetween(pricing.currency ?? 'usd', display, exchangeRate)
}

/** The fields that were typed, in the other unit. */
function scaleFields(fields: Partial<Rates>, factor: number): Partial<Rates> {
  if (factor === 1) {
    return fields
  }

  const scaled: Partial<Rates> = {}

  for (const name of RATE_NAMES) {
    const value = fields[name]

    if (value !== undefined) {
      scaled[name] = value * factor
    }
  }

  return scaled
}

/** A full row with the typed fields laid over it. */
function overlay(base: Rates | null, fields: Partial<Rates>): Rates {
  const row = base ?? ZERO_RATES

  return {
    input: fields.input ?? row.input,
    output: fields.output ?? row.output,
    cacheRead: fields.cacheRead ?? row.cacheRead,
    cacheWrite: fields.cacheWrite ?? row.cacheWrite,
  }
}

// The file's rows are in its own unit, so they are scaled into the row's
// currency before the menu's own rows are laid over them.
function inCurrency(pricing: Pricing | null, factor: number): Pricing | null {
  if (pricing === null || factor === 1) {
    return pricing
  }

  const models: Record<string, Rates> = {}

  for (const [model, rates] of Object.entries(pricing.models)) {
    if (isModelKey(model)) {
      models[model] = overlay(null, scaleFields(rates, factor))
    }
  }

  return {
    multiplier: pricing.multiplier,
    models,
    fallback: pricing.fallback === undefined ? undefined : overlay(null, scaleFields(pricing.fallback, factor)),
  }
}

/**
 * The rows actually in force for `display`: the menu's typed fields laid over
 * the file's rows, each in its own unit converted into `display` first. A
 * field the menu never typed keeps following the file's row for that model
 * (or the file's fallback); a menu row saved before its unit was kept is read
 * as already being in `display`, as it always was.
 */
export function withRates(
  pricing: Pricing | null,
  stored: StoredPricing | null,
  display: 'usd' | 'cny' = 'usd',
  exchangeRate = 1,
): Pricing | null {
  const file = inCurrency(pricing, factorFor(pricing, display, exchangeRate))

  if (stored === null) {
    return file
  }

  const typed = factorBetween(stored.currency ?? display, display, exchangeRate)
  const fallback = stored.fallback === undefined
    ? file?.fallback
    : overlay(file?.fallback ?? null, scaleFields(stored.fallback, typed))
  const models: Record<string, Rates> = { ...(file?.models ?? {}) }
  // Broader keys first, so a row like `sonnet` is in force before an exact row
  // that typed only some fields is laid over it. Otherwise the result depends
  // on the order the person typed the two rows in.
  const typedRows = Object.entries(stored.models ?? {})
    .filter(([model]) => isModelKey(model))
    .sort(([left], [right]) => left.length - right.length
      || left.toLowerCase().localeCompare(right.toLowerCase()))

  for (const [model, fields] of typedRows) {
    // A field that was never typed keeps whatever would have been in force
    // for this key without it: the file's row, another row the key is part
    // of, or the fallback.
    const without: Pricing = { multiplier: 1, models, fallback }
    const base = ratesFor(without, model)
    // A file row (or an earlier menu row) may differ only by case. Keep one
    // key per id, or the case-insensitive lookup would keep returning the old
    // row and the typed one would never be consulted.
    const clash = Object.keys(models)
      .find(name => name !== model && name.toLowerCase() === model.toLowerCase())

    if (clash !== undefined) {
      delete models[clash]
    }

    models[model] = overlay(base, scaleFields(fields, typed))
  }

  if (fallback === undefined && Object.keys(models).length === 0) {
    return file
  }

  return { multiplier: file?.multiplier ?? 1, models, fallback }
}

// A converted rate keeps twelve significant digits: enough for any price per
// million tokens, few enough that 21.6 / 7.2 reads back as 3.
function rounded(fields: Partial<Rates>): Partial<Rates> {
  const out: Partial<Rates> = {}

  for (const name of RATE_NAMES) {
    const value = fields[name]

    if (value !== undefined) {
      out[name] = Number(value.toPrecision(12))
    }
  }

  return out
}

/**
 * A stored record rewritten into `currency`, for a rate typed while another
 * unit is chosen: its rows move by the exchange rate and it names the new
 * unit. A record saved before the unit was kept is read as already being in
 * it, so the numbers the fields showed do not change under the person typing.
 */
export function retyped(
  stored: StoredPricing,
  currency: 'usd' | 'cny',
  exchangeRate: number,
): StoredPricing {
  if (stored.currency === undefined || stored.currency === currency) {
    return { ...stored, currency }
  }

  const factor = factorBetween(stored.currency, currency, exchangeRate)
  const next: StoredPricing = { ...stored, currency }

  if (stored.models !== undefined) {
    const models: Record<string, Partial<Rates>> = {}

    for (const [model, fields] of Object.entries(stored.models)) {
      if (isModelKey(model)) {
        models[model] = rounded(scaleFields(fields, factor))
      }
    }

    next.models = models
  }

  if (stored.fallback !== undefined) {
    next.fallback = rounded(scaleFields(stored.fallback, factor))
  }

  return next
}

/**
 * A record with one rate typed over it. The model's other fields keep what the
 * record already gave, and the record is moved into the unit the typed value is
 * in first, so every row in it stays in the unit it names.
 */
export function withTypedRate(
  stored: StoredPricing | null,
  model: string,
  name: keyof Rates,
  value: number,
  currency: 'usd' | 'cny',
  exchangeRate: number,
): StoredPricing {
  const entry = retyped(stored ?? {}, currency, exchangeRate)

  if (!isModelKey(model)) {
    return entry
  }

  const models = { ...(entry.models ?? {}) }
  const clash = Object.keys(models)
    .find(key => key !== model && key.toLowerCase() === model.toLowerCase())
  const prev = (Object.prototype.hasOwnProperty.call(models, model) ? models[model] : undefined)
    ?? (clash !== undefined ? models[clash] : undefined)
    ?? {}

  if (clash !== undefined) {
    delete models[clash]
  }

  models[model] = { ...prev, [name]: value }

  return {
    ...entry,
    models,
  }
}
