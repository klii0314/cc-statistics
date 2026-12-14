import type { EngineInterface } from 'claude-code'

import type { Fields, Rates, StoredPricing } from '../types'
import { readFields, sameFields } from './fields'
import { isModelKey, readRateFields, readRates } from './pricing'

// Each setting has its own key, so two sessions changing different settings
// cannot overwrite each other's value in a read-modify-write race. The `settings`
// record below is still written as a readable mirror for older builds and for
// a value not yet stored under its own key; it is not authoritative once that
// key exists.
const SETTINGS_KEY = 'settings'
const SETTINGS_VERSION = 1
const LEGACY_KEYS = ['fields', 'rates', 'currency', 'exchangeRate'] as const
const SETTING_KEYS = {
  fields: 'settings:fields',
  rates: 'settings:rates',
  currency: 'settings:currency',
  exchangeRate: 'settings:exchangeRate',
} as const

type SettingName = keyof typeof SETTING_KEYS
type StoredSetting = { value: unknown }

function readStoredSetting(raw: unknown): StoredSetting | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return null
  }

  const record = raw as { value?: unknown }

  return Object.prototype.hasOwnProperty.call(record, 'value') ? { value: record.value } : null
}

function sameFieldsOrNull(a: Fields | null, b: Fields | null): boolean {
  return a === null || b === null ? a === b : sameFields(a, b)
}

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

type Loaded = {
  settings: Settings
  /** True when at least one value came from the older four-key layout. */
  legacy: boolean
  /** True when rates came from a saved record rather than a legacy key. */
  ratesFromRecord: boolean
}

// The record and keys older builds wrote: a fallback for a setting that has
// not been written under its own key yet.
async function readOldSettings($: EngineInterface): Promise<Loaded | null> {
  try {
    const raw = await $.store.get(SETTINGS_KEY)

    if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
      return {
        settings: readRecord(raw as Record<string, unknown>),
        legacy: false,
        ratesFromRecord: true,
      }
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
      ratesFromRecord: false,
    }
  } catch {
    // A store that cannot be read is not a store with everything unset: the
    // caller keeps the values it already has and asks again later.
    return null
  }
}

async function readSettings($: EngineInterface): Promise<Loaded | null> {
  try {
    const [fieldsRaw, ratesRaw, currencyRaw, exchangeRaw] = await Promise.all(
      (Object.keys(SETTING_KEYS) as SettingName[]).map(name => $.store.get(SETTING_KEYS[name])),
    )
    const fields = readStoredSetting(fieldsRaw)
    const rates = readStoredSetting(ratesRaw)
    const currency = readStoredSetting(currencyRaw)
    const exchangeRate = readStoredSetting(exchangeRaw)
    const any = fields !== null || rates !== null || currency !== null || exchangeRate !== null

    if (!any) {
      return readOldSettings($)
    }

    const missing = fields === null || rates === null || currency === null || exchangeRate === null
    const old = missing ? await readOldSettings($) : null

    if (missing && old === null) {
      // The keys that are not written yet cannot be read from the old record
      // either: keep the values this session already has rather than taking
      // an unreadable store for an empty one.
      return null
    }

    const base = old?.settings ?? {
      fields: null,
      rates: null,
      currency: null,
      exchangeRate: null,
    }

    return {
      settings: {
        fields: fields === null ? base.fields : readFields(fields.value),
        rates: rates === null ? base.rates : readStoredPricing(rates.value),
        currency: currency === null
          ? base.currency
          : isCurrency(currency.value) ? currency.value : null,
        exchangeRate: exchangeRate === null
          ? base.exchangeRate
          : isExchangeRate(exchangeRate.value) ? exchangeRate.value : null,
      },
      legacy: old?.legacy ?? false,
      // A per-setting key is a saved choice even when its value is null; a
      // missing key falls back to the record or the older four-key layout.
      ratesFromRecord: rates !== null ? true : (old?.ratesFromRecord ?? false),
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
  perSettingKeys = true,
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

      const current = loaded.settings
      const changed = change(current, loaded.ratesFromRecord)
      const writes: Promise<void>[] = []

      // Only the settings this call changes go to their own keys: another
      // session editing a different setting writes a different key, so neither
      // can overwrite the other. A migration from an older build writes the
      // mirror only: it must not replace a setting another session just saved
      // under that setting's key.
      if (perSettingKeys) {
        if (!sameFieldsOrNull(current.fields, changed.fields)) {
          writes.push($.store.set(SETTING_KEYS.fields, { value: changed.fields }))
        }

        if (!sameRates(current.rates, changed.rates)) {
          writes.push($.store.set(SETTING_KEYS.rates, { value: changed.rates }))
        }

        if (current.currency !== changed.currency) {
          writes.push($.store.set(SETTING_KEYS.currency, { value: changed.currency }))
        }

        if (current.exchangeRate !== changed.exchangeRate) {
          writes.push($.store.set(SETTING_KEYS.exchangeRate, { value: changed.exchangeRate }))
        }
      }

      await Promise.all(writes)

      // The mirror keeps older builds and a not-yet-written setting readable.
      // It is a convenience only: reads prefer the per-setting keys above.
      await $.store.set(SETTINGS_KEY, {
        version: SETTINGS_VERSION,
        ...changed,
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
    }), false, false)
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
