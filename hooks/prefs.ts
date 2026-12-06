import type { EngineInterface } from 'claude-code'

import type { Fields, Rates, StoredPricing } from '../types'
import { readFields } from './fields'
import { isModelKey, readRateFields, readRates } from './pricing'

// Every setting the sessions share lives in one record, so a session reads the
// store once to follow what another session changed. An install from before
// this was merged still has four keys; they are folded into the record the
// first time they are read.
const SETTINGS_KEY = 'settings'
const SETTINGS_VERSION = 1
const LEGACY_KEYS = ['fields', 'rates', 'currency', 'exchangeRate'] as const

/** How often a session reads the shared settings back. */
export const SETTINGS_SYNC_MS = 3000

/** What the sessions share; anything unset means "nobody chose it". */
export type Settings = {
  fields: Fields | null
  rates: StoredPricing | null
  currency: 'usd' | 'cny' | null
  exchangeRate: number | null
}

const NONE: Settings = Object.freeze({
  fields: null,
  rates: null,
  currency: null,
  exchangeRate: null,
})

function isCurrency(raw: unknown): raw is 'usd' | 'cny' {
  return raw === 'usd' || raw === 'cny'
}

function isExchangeRate(raw: unknown): raw is number {
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0
}

/**
 * What the menu saves: the fields typed for a model, plus those typed for any
 * model no row names. An earlier version stored a single flat row, which
 * reads as the fallback.
 */
export function readStoredPricing(raw: unknown): StoredPricing | null {
  const flat = readRates(raw)

  if (flat !== null) {
    return { fallback: flat }
  }

  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return null
  }

  const record = raw as { models?: unknown; fallback?: unknown; currency?: unknown }
  const stored: StoredPricing = {}
  const models = record.models

  if (models !== null && typeof models === 'object' && !Array.isArray(models)) {
    const rows: Record<string, Partial<Rates>> = {}

    for (const [model, row] of Object.entries(models)) {
      const fields = readRateFields(row)

      if (fields !== null && isModelKey(model)) {
        rows[model] = fields
      }
    }

    if (Object.keys(rows).length > 0) {
      stored.models = rows
    }
  }

  const fallback = readRateFields(record.fallback)

  if (fallback !== null) {
    stored.fallback = fallback
  }

  if (isCurrency(record.currency)) {
    stored.currency = record.currency
  }

  return stored.models === undefined && stored.fallback === undefined ? null : stored
}

function sameRateFields(a: Partial<Rates> | undefined, b: Partial<Rates> | undefined): boolean {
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

  if (a.currency !== b.currency || !sameRateFields(a.fallback, b.fallback)) {
    return false
  }

  const left = a.models ?? {}
  const right = b.models ?? {}
  const names = new Set([...Object.keys(left), ...Object.keys(right)])

  for (const name of names) {
    if (!sameRateFields(left[name], right[name])) {
      return false
    }
  }

  return true
}

function readRecord(raw: Record<string, unknown>): Settings {
  return {
    fields: readFields(raw.fields),
    rates: readStoredPricing(raw.rates),
    currency: isCurrency(raw.currency) ? raw.currency : null,
    exchangeRate: isExchangeRate(raw.exchangeRate) ? raw.exchangeRate : null,
  }
}

type Loaded = { settings: Settings; legacy: boolean }

async function readSettings($: EngineInterface): Promise<Loaded> {
  try {
    const raw = await $.store.get(SETTINGS_KEY)

    if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
      return { settings: readRecord(raw as Record<string, unknown>), legacy: false }
    }

    const [fields, rates, currency, exchangeRate] = await Promise.all(
      LEGACY_KEYS.map(key => $.store.get(key)),
    )

    return {
      settings: {
        fields: readFields(fields),
        rates: readStoredPricing(rates),
        currency: isCurrency(currency) ? currency : null,
        exchangeRate: isExchangeRate(exchangeRate) ? exchangeRate : null,
      },
      legacy: true,
    }
  } catch {
    return { settings: NONE, legacy: false }
  }
}

function hasAny(settings: Settings): boolean {
  return settings.fields !== null
    || settings.rates !== null
    || settings.currency !== null
    || settings.exchangeRate !== null
}

// The four keys an older build wrote are gone once the record holds them, so a
// rate cleared from the record cannot come back from them.
let legacyDropped = false

async function dropLegacy($: EngineInterface): Promise<void> {
  if (legacyDropped) {
    return
  }

  legacyDropped = true
  await Promise.all(LEGACY_KEYS.map(key => $.store.delete(key).catch(() => undefined)))
}

// Writes queue behind one another: each reads the record when its turn comes,
// so a change to one setting never lands on top of a stale copy of another.
let writeQueue: Promise<void> = Promise.resolve()

/**
 * Changes the shared settings and returns once the store has answered. A
 * refused write leaves the other sessions as they were.
 */
function updateSettings(
  $: EngineInterface,
  change: (current: Settings) => Settings,
): Promise<void> {
  const next = writeQueue.then(async () => {
    try {
      const { settings } = await readSettings($)

      await $.store.set(SETTINGS_KEY, { version: SETTINGS_VERSION, ...change(settings) })
      await dropLegacy($)
    } catch {
      // A refused write leaves the other sessions as they were.
    }
  })

  writeQueue = next

  return next
}

/**
 * What the sessions share right now. The first read of an older install folds
 * its four keys into the one record, so every later read is a single get.
 */
export async function loadSettings($: EngineInterface): Promise<Settings> {
  const { settings, legacy } = await readSettings($)

  if (legacy && hasAny(settings)) {
    void updateSettings($, () => settings)
  }

  return settings
}

export function saveFields($: EngineInterface, fields: Fields): Promise<void> {
  return updateSettings($, current => ({ ...current, fields }))
}

export async function savedRates($: EngineInterface): Promise<StoredPricing | null> {
  return (await loadSettings($)).rates
}

export function saveRates($: EngineInterface, rates: StoredPricing): Promise<void> {
  return updateSettings($, current => ({ ...current, rates }))
}

export function clearRates($: EngineInterface): Promise<void> {
  return updateSettings($, current => ({ ...current, rates: null }))
}

export function saveCurrency($: EngineInterface, currency: 'usd' | 'cny'): Promise<void> {
  return updateSettings($, current => ({ ...current, currency }))
}

export function saveExchangeRate($: EngineInterface, exchangeRate: number): Promise<void> {
  return updateSettings($, current => ({ ...current, exchangeRate }))
}
