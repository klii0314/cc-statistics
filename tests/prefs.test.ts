import type { EngineInterface } from 'claude-code'
import { expect, test } from 'claude-code/testing'

import {
  clearRates,
  loadSettings,
  mergeRates,
  readStoredPricing,
  sameRates,
  saveCurrency,
  saveFields,
  saveRates,
} from '../hooks/prefs'

const ROW = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 }

test('a saved row keeps the fields it names and drops one with a typo', () => {
  expect(readStoredPricing({ models: { m: { input: 3 } } })).toEqual({ models: { m: { input: 3 } } })
  expect(readStoredPricing({ models: { m: { input: 3, output: '15' } } })).toBeNull()
  expect(readStoredPricing({ models: { m: {} } })).toBeNull()
  expect(readStoredPricing({ models: { '': ROW, __proto__: ROW, ok: ROW } })).toEqual({ models: { ok: ROW } })
  expect(readStoredPricing({ fallback: { input: 2 }, currency: 'cny' }))
    .toEqual({ fallback: { input: 2 }, currency: 'cny' })
  // An earlier version stored a single flat row, which reads as the fallback.
  expect(readStoredPricing(ROW)).toEqual({ fallback: ROW })
  expect(readStoredPricing({ currency: 'usd' })).toBeNull()
  expect(readStoredPricing(null)).toBeNull()
})

test('two saved records compare by their rows and the unit they name', () => {
  const stored = { models: { m: { input: 3 } }, currency: 'usd' as const }

  expect(sameRates(stored, { models: { m: { input: 3 } }, currency: 'usd' })).toBe(true)
  expect(sameRates(stored, { models: { m: { input: 3 } } })).toBe(false)
  expect(sameRates(stored, { models: { m: { input: 3, output: 15 } }, currency: 'usd' })).toBe(false)
  expect(sameRates(stored, { models: { n: { input: 3 } }, currency: 'usd' })).toBe(false)
  expect(sameRates(null, null)).toBe(true)
  expect(sameRates(null, stored)).toBe(false)
})

function engine(store: Map<string, unknown>): EngineInterface {
  return {
    store: {
      get: async (key: string) => store.get(key) ?? null,
      set: async (key: string, value: unknown) => {
        store.set(key, value)
      },
      delete: async (key: string) => {
        store.delete(key)
      },
      keys: async () => [...store.keys()],
    },
  } as unknown as EngineInterface
}

const FIELDS = { ttft: false, tps: true, tokens: true, cache: true, turn: true, session: true }

test('two sessions changing different settings keep both changes', async () => {
  const store = new Map<string, unknown>()
  const a = engine(store)
  const b = engine(store)

  await Promise.all([saveFields(a, FIELDS), saveCurrency(b, 'cny')])

  // Each change went to its own key, so neither write replaced the other.
  expect(store.get('settings:fields')).toEqual({ value: FIELDS })
  expect(store.get('settings:currency')).toEqual({ value: 'cny' })

  const loaded = await loadSettings(a)

  expect(loaded?.fields).toEqual(FIELDS)
  expect(loaded?.currency).toBe('cny')
})

test('a per-setting key wins over a stale mirror, a missing one falls back', async () => {
  const store = new Map<string, unknown>()
  const a = engine(store)

  store.set('settings', {
    version: 1,
    fields: { ...FIELDS, ttft: true },
    rates: null,
    currency: 'usd',
    exchangeRate: 7.2,
  })
  store.set('settings:fields', { value: FIELDS })

  const loaded = await loadSettings(a)

  expect(loaded?.fields).toEqual(FIELDS)
  expect(loaded?.currency).toBe('usd')
  expect(loaded?.exchangeRate).toBe(7.2)
})

test('a cleared setting is stored as cleared, not as missing', async () => {
  const store = new Map<string, unknown>()
  const a = engine(store)

  await saveRates(a, { models: { m: { input: 3 } } })
  await clearRates(a)

  expect(store.get('settings:rates')).toEqual({ value: null })
  expect((await loadSettings(a))?.rates).toBeNull()
})

test('a cleared rates key is a saved choice even when other keys are legacy', async () => {
  const store = new Map<string, unknown>()
  const a = engine(store)

  store.set('settings:rates', { value: null })
  store.set('fields', FIELDS)

  let fromRecord: boolean | null = null
  const merged = await mergeRates(a, (current, fromSaved) => {
    fromRecord = fromSaved

    return current
  })

  // The legacy fields key must not make a cleared rates key look absent.
  expect(fromRecord).toBe(true)
  expect(merged).toBeNull()
})
