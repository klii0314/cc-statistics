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
    const aRow = Object.prototype.hasOwnProperty.call(left, name) ? left[name] : undefined
    const bRow = Object.prototype.hasOwnProperty.call(right, name) ? right[name] : undefined

    if (!sameRateFields(aRow, bRow)) {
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

async function readSettings($: EngineInterface): Promise<Loaded | null> {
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
    // A store that cannot be read is not a store with everything unset: the
    // caller keeps the values it already has and asks again later.
    return null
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
// Counts local settings writes so a background sync tick that started before
// (or during) a menu edit does not overwrite the row with a stale snapshot.
let writeRevision = 0
let pendingWrites = 0

/** Monotonic count of local settings writes started in this load. */
export function settingsRevision(): number {
  return writeRevision
}

/** True while a local settings write is still queued or running. */
export function hasPendingSettingsWrite(): boolean {
  return pendingWrites > 0
}

/**
 * Changes the shared settings and returns once the store has answered. A
 * refused write leaves the other sessions as they were.
 */
function updateSettings(
  $: EngineInterface,
  change: (current: Settings, fromRecord: boolean) => Settings,
  track = true,
): Promise<void> {
  if (track) {
    writeRevision += 1
    pendingWrites += 1
  }

  const next = writeQueue.then(async () => {
    try {
      const loaded = await readSettings($)

      // A store that cannot be read cannot be merged into: leave it alone and
      // let a later write try again.
      if (loaded === null) {
        return
      }

      await $.store.set(SETTINGS_KEY, {
        version: SETTINGS_VERSION,
        ...change(loaded.settings, !loaded.legacy),
      })
      await dropLegacy($)
    } catch {
      // A refused write leaves the other sessions as they were.
    } finally {
      if (track) {
        pendingWrites -= 1
      }
    }
  })

  writeQueue = next

  return next
}

/** Resolves once every settings write queued so far has had its turn. */
export function settleSettings(): Promise<void> {
  return writeQueue
}

/**
 * What the sessions share right now. The first read of an older install folds
 * its four keys into the one record, so every later read is a single get.
 */
export async function loadSettings($: EngineInterface): Promise<Settings | null> {
  const loaded = await readSettings($)

  if (loaded === null) {
    return null
  }

  if (loaded.legacy && hasAny(loaded.settings)) {
    // Merge field by field into whatever the record holds now: another
    // session may have migrated or changed a setting between the read above
    // and this write.
    const legacy = loaded.settings

    void updateSettings($, (current, fromRecord) => ({
      fields: current.fields ?? legacy.fields,
      // A record that exists with null rates says those rates were cleared; a
      // legacy key must not fill them back in.
      rates: current.rates ?? (fromRecord ? null : legacy.rates),
      currency: current.currency ?? legacy.currency,
      exchangeRate: current.exchangeRate ?? legacy.exchangeRate,
    }), false)
  }

  return loaded.settings
}

export function saveFields($: EngineInterface, fields: Fields): Promise<void> {
  return updateSettings($, current => ({ ...current, fields }))
}

/** Undefined when the store could not be read, so the caller can wait. */
export async function savedRates($: EngineInterface): Promise<StoredPricing | null | undefined> {
  const settings = await loadSettings($)

  return settings === null ? undefined : settings.rates
}

export function saveRates($: EngineInterface, rates: StoredPricing): Promise<void> {
  return updateSettings($, current => ({ ...current, rates }))
}

/**
 * Changes the rates against the record as it is when the write's turn comes,
 * so a rate another session typed for a different model is not lost. The
 * callback also learns whether the rates came from a saved record (a null then
 * means "cleared") and the fx the shared record is using now.
 */
export function mergeRates(
  $: EngineInterface,
  change: (
    current: StoredPricing | null,
    fromRecord: boolean,
    exchangeRate: number | null,
  ) => StoredPricing | null,
): Promise<StoredPricing | null> {
  let merged: StoredPricing | null = null

  return updateSettings($, (current, fromRecord) => {
    merged = change(current.rates, fromRecord, current.exchangeRate)

    return { ...current, rates: merged }
  }).then(() => merged)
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
