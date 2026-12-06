import { expect, test } from 'claude-code/testing'

import { readStoredPricing, sameRates } from '../hooks/prefs'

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
