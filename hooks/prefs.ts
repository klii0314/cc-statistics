import type { EngineInterface } from 'claude-code'

import type { Fields, Rates, StoredPricing } from '../types'
import { readFields } from './fields'
import { isModelKey, readRates } from './pricing'

// The selection sleeps in `$.store`, so a toggle in one session reaches the
// others within a few seconds.
const FIELDS_KEY = 'fields'
export const FIELD_SYNC_MS = 3000

export async function savedFields($: EngineInterface): Promise<Fields | null> {
  try {
    return readFields(await $.store.get(FIELDS_KEY))
  } catch {
    return null
  }
}

export async function saveFields($: EngineInterface, fields: Fields): Promise<void> {
  try {
    await $.store.set(FIELDS_KEY, fields)
  } catch {
    // A refused write leaves the other sessions as they were.
  }
}

// The four prices live in `$.store` too, so every session prices the same and
// a value survives a restart. They are laid over the file's rows.
const RATES_KEY = 'rates'

// What the menu saves: a row per model, plus one for any model it does not
// name. An earlier version stored a single flat row, which reads as the
// fallback.
export function readStoredPricing(raw: unknown): StoredPricing | null {
  const flat = readRates(raw)

  if (flat !== null) {
    return { fallback: flat }
  }

  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return null
  }

  const record = raw as { models?: unknown; fallback?: unknown }
  const stored: StoredPricing = {}
  const models = record.models

  if (models !== null && typeof models === 'object' && !Array.isArray(models)) {
    const rows: Record<string, Rates> = {}

    for (const [model, row] of Object.entries(models)) {
      const rates = readRates(row)

      if (rates !== null && isModelKey(model)) {
        rows[model] = rates
      }
    }

    if (Object.keys(rows).length > 0) {
      stored.models = rows
    }
  }

  const fallback = readRates(record.fallback)

  if (fallback !== null) {
    stored.fallback = fallback
  }

  return stored.models === undefined && stored.fallback === undefined ? null : stored
}

export async function savedRates($: EngineInterface): Promise<StoredPricing | null> {
  try {
    return readStoredPricing(await $.store.get(RATES_KEY))
  } catch {
    return null
  }
}

export async function saveRates($: EngineInterface, rates: StoredPricing): Promise<void> {
  try {
    await $.store.set(RATES_KEY, rates)
  } catch {
    // A refused write costs the next session the value, never this row.
  }
}

export async function clearRates($: EngineInterface): Promise<void> {
  try {
    await $.store.delete(RATES_KEY)
  } catch {
    // A store that refuses still leaves this session's row reverted.
  }
}

function sameRateRow(a: Rates | undefined, b: Rates | undefined): boolean {
  if (a === undefined || b === undefined) {
    return a === b
  }

  return a.input === b.input
    && a.output === b.output
    && a.cacheRead === b.cacheRead
    && a.cacheWrite === b.cacheWrite
}

export function sameRates(a: StoredPricing | null, b: StoredPricing | null): boolean {
  if (a === null || b === null) {
    return a === b
  }

  if (!sameRateRow(a.fallback, b.fallback)) {
    return false
  }

  const left = a.models ?? {}
  const right = b.models ?? {}
  const names = new Set([...Object.keys(left), ...Object.keys(right)])

  for (const name of names) {
    if (!sameRateRow(left[name], right[name])) {
      return false
    }
  }

  return true
}

// The unit the costs are shown in.
const CURRENCY_KEY = 'currency'

export async function savedCurrency($: EngineInterface): Promise<'usd' | 'cny' | null> {
  try {
    const raw = await $.store.get(CURRENCY_KEY)

    return raw === 'usd' || raw === 'cny' ? raw : null
  } catch {
    return null
  }
}

export async function saveCurrency($: EngineInterface, currency: 'usd' | 'cny'): Promise<void> {
  try {
    await $.store.set(CURRENCY_KEY, currency)
  } catch {
    // A refused write leaves the other sessions as they were.
  }
}

// The yuan-per-dollar the ledger's figures are shown at.
const FX_KEY = 'exchangeRate'

export async function savedExchangeRate($: EngineInterface): Promise<number | null> {
  try {
    const raw = await $.store.get(FX_KEY)

    return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : null
  } catch {
    return null
  }
}

export async function saveExchangeRate($: EngineInterface, rate: number): Promise<void> {
  try {
    await $.store.set(FX_KEY, rate)
  } catch {
    // A refused write leaves the other sessions as they were.
  }
}
