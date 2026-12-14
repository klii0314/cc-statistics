import { expect, test } from 'claude-code/testing'

import type { StoredPricing } from '../types'
import {
  costOf,
  factorFor,
  hasRates,
  isModelKey,
  parsePricing,
  ratesFor,
  retyped,
  safeModelId,
  withRates,
  withTypedRate,
} from '../hooks/pricing'

const ROW = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 }

test('a response is priced per token kind, per million, times the multiplier', () => {
  const pricing = parsePricing({ multiplier: 0.5, models: { 'claude-sonnet-5-5': ROW } })

  if (pricing === null) {
    throw new Error('the file should parse')
  }

  const rates = ratesFor(pricing, 'claude-sonnet-5-5')

  if (rates === null) {
    throw new Error('the model should match')
  }

  const usd = costOf(rates, {
    input_tokens: 1_000_000,
    output_tokens: 1_000_000,
    cache_read_input_tokens: 1_000_000,
    cache_creation_input_tokens: 1_000_000,
  }, pricing.multiplier)

  expect(Math.abs(usd - (3 + 15 + 0.3 + 3.75) * 0.5) < 1e-9).toBe(true)
})

test('a model id matches its exact row, then the longest part of it, then the fallback', () => {
  const pricing = parsePricing({
    models: { sonnet: ROW, 'claude-sonnet-5-5': { ...ROW, output: 99 } },
    fallback: { ...ROW, output: 7 },
  })

  if (pricing === null) {
    throw new Error('the file should parse')
  }

  expect(ratesFor(pricing, 'claude-sonnet-5-5')?.output).toBe(99)
  expect(ratesFor(pricing, 'claude-sonnet-5-5-20260101')?.output).toBe(99)
  expect(ratesFor(pricing, 'claude-haiku-9')?.output).toBe(7)
})

test('a malformed row costs that model only, and a bad multiplier reads as 1', () => {
  const pricing = parsePricing({
    multiplier: 0,
    models: { good: ROW, bad: { input: 1 } },
  })

  if (pricing === null) {
    throw new Error('the file should parse')
  }

  expect(pricing.multiplier).toBe(1)
  expect(Object.keys(pricing.models)).toEqual(['good'])
  expect(hasRates(pricing)).toBe(true)
  expect(ratesFor(pricing, 'nothing')).toBeNull()
})

test('a file with no rate row only scales the ledger', () => {
  const pricing = parsePricing({ multiplier: 0.2 })

  if (pricing === null) {
    throw new Error('the file should parse')
  }

  expect(hasRates(pricing)).toBe(false)
  expect(pricing.multiplier).toBe(0.2)
})

test('anything but a JSON object is no pricing at all', () => {
  expect(parsePricing(null)).toBeNull()
  expect(parsePricing([])).toBeNull()
  expect(parsePricing('rates')).toBeNull()
})

test('a currency name is read regardless of case and surrounding spaces', () => {
  expect(parsePricing({ currency: 'CNY' })?.currency).toBe('cny')
  expect(parsePricing({ currency: ' Cny ' })?.currency).toBe('cny')
  expect(parsePricing({ currency: 'USD' })?.currency).toBe('usd')
  // An unknown name still reads as dollars, with a warning from loadPricing.
  expect(parsePricing({ currency: 'eur' })?.currency).toBe('usd')
})

test('a prototype key is not a model row, and neither is an empty one', () => {
  // JSON.parse keeps `__proto__` as an own key; reading it into the table
  // would rewrite the table's prototype instead of adding a row. An empty key
  // is contained in every model id, so it would match them all.
  const pricing = parsePricing(JSON.parse(`{
    "models": {
      "__proto__": ${JSON.stringify(ROW)},
      "": ${JSON.stringify(ROW)},
      "sonnet": ${JSON.stringify(ROW)}
    }
  }`))

  if (pricing === null) {
    throw new Error('the file should parse')
  }

  expect(Object.keys(pricing.models)).toEqual(['sonnet'])
})

test('a model key must be a string, not just any value', () => {
  expect(isModelKey(undefined as unknown as string)).toBe(false)
  expect(isModelKey(42 as unknown as string)).toBe(false)
  expect(isModelKey('sonnet')).toBe(true)
})

test('a name inherited from Object is not a model key', () => {
  expect(isModelKey('toString')).toBe(false)
  expect(isModelKey('valueOf')).toBe(false)
  expect(isModelKey('hasOwnProperty')).toBe(false)
  expect(isModelKey('__proto__')).toBe(false)
})

test('a model id is made safe to store and draw', () => {
  expect(safeModelId(undefined)).toBe('unknown')
  expect(safeModelId(42)).toBe('unknown')
  expect(safeModelId('__proto__')).toBe('unknown')
  expect(safeModelId('   ')).toBe('unknown')
  expect(safeModelId('  claude-sonnet  ')).toBe('claude-sonnet')
  expect(safeModelId('bad\nname')).toBe('badname')
  expect(safeModelId('\u001b[31mred')).toBe('red')
  expect(safeModelId('a‮b')).toBe('ab')
  expect(isModelKey('bad\nname')).toBe(false)

  const long = 'x'.repeat(300)
  const short = safeModelId(long)

  expect(short).not.toBe(long)
  expect(short.length).toBeLessThanOrEqual(128)
  expect(isModelKey(short)).toBe(true)
})

test('the file\'s rows scale into the chosen currency', () => {
  const file = parsePricing({ models: { sonnet: ROW }, fallback: { ...ROW, input: 2 } })

  if (file === null) {
    throw new Error('the file should parse')
  }

  // Under ¥ the file's dollars are converted before they are matched, so a
  // model matching the `sonnet` row is priced at 3 * 7.2, not 3.
  const yuan = withRates(file, null, 'cny', 7.2)

  if (yuan === null) {
    throw new Error('the file should merge')
  }

  expect(Math.abs((ratesFor(yuan, 'claude-sonnet-5-5')?.input ?? 0) - 21.6) < 1e-9).toBe(true)
  expect(Math.abs((ratesFor(yuan, 'claude-haiku-9')?.input ?? 0) - 14.4) < 1e-9).toBe(true)
})

test('a field typed in the menu wins; the ones never typed follow the file', () => {
  const file = parsePricing({ models: { sonnet: ROW }, fallback: { ...ROW, input: 2 } })

  if (file === null) {
    throw new Error('the file should parse')
  }

  // A row saved before its unit was kept is read as already being in the
  // chosen currency, as it always was: it wins unscaled.
  const menu = { models: { 'claude-sonnet-5-5': { input: 9 } } }
  const merged = withRates(file, menu, 'cny', 7.2)

  if (merged === null) {
    throw new Error('the menu should merge')
  }

  expect(ratesFor(merged, 'claude-sonnet-5-5')?.input).toBe(9)
  // The other three were never typed, so they keep the file's converted row.
  expect(Math.abs((ratesFor(merged, 'claude-sonnet-5-5')?.output ?? 0) - 108) < 1e-9).toBe(true)
  expect(Math.abs((ratesFor(merged, 'claude-sonnet-5-5')?.cacheRead ?? 0) - 2.16) < 1e-9).toBe(true)
  expect(ratesFor(merged, 'claude-haiku-9')?.input).toBe(14.4)

  // The same for a fallback: only the typed field is the menu's.
  const menuFallback = withRates(file, { fallback: { input: 4 } }, 'cny', 7.2)

  if (menuFallback === null) {
    throw new Error('the menu fallback should merge')
  }

  expect(ratesFor(menuFallback, 'claude-haiku-9')?.input).toBe(4)
  expect(Math.abs((ratesFor(menuFallback, 'claude-haiku-9')?.output ?? 0) - 108) < 1e-9).toBe(true)
})

test('a menu row converts from the unit it was typed in', () => {
  const typed = { models: { m: { input: 3, output: 15 } }, currency: 'usd' as const }

  // Dollars typed under $: under ¥ they are 7.2 times the number typed, and
  // the fields never typed stay at zero.
  const yuan = withRates(null, typed, 'cny', 7.2)
  const dollars = withRates(null, typed, 'usd', 7.2)

  expect(ratesFor(yuan ?? { multiplier: 1, models: {} }, 'm')?.input).toBe(21.6)
  expect(ratesFor(yuan ?? { multiplier: 1, models: {} }, 'm')?.output).toBe(108)
  expect(ratesFor(yuan ?? { multiplier: 1, models: {} }, 'm')?.cacheRead).toBe(0)
  expect(ratesFor(dollars ?? { multiplier: 1, models: {} }, 'm')?.input).toBe(3)

  // Yuan typed under ¥: the number does not move until $ is chosen.
  const inYuan = { models: { m: { input: 21.6 } }, currency: 'cny' as const }
  const backInDollars = ratesFor(withRates(null, inYuan, 'usd', 7.2) ?? { multiplier: 1, models: {} }, 'm')?.input ?? 0

  expect(ratesFor(withRates(null, inYuan, 'cny', 7.2) ?? { multiplier: 1, models: {} }, 'm')?.input).toBe(21.6)
  expect(Math.abs(backInDollars - 3) < 1e-9).toBe(true)
})

test('a field typed for a model follows another row the model is part of', () => {
  // `sonnet` was typed in full; only `input` is typed for the exact id. The
  // other three keep what `sonnet` says, rather than dropping to zero.
  const stored = { models: { sonnet: ROW, 'claude-sonnet-5-5': { input: 9 } } }
  const merged = withRates(null, stored)

  expect(ratesFor(merged ?? { multiplier: 1, models: {} }, 'claude-sonnet-5-5'))
    .toEqual({ input: 9, output: 15, cacheRead: 0.3, cacheWrite: 3.75 })
})

test('the order two menu rows were typed in does not change the result', () => {
  // The exact row was typed first, before the broader `sonnet` row existed:
  // its untyped fields must still pick `sonnet` up afterwards.
  const stored = { models: { 'claude-sonnet-5-5': { input: 9 }, sonnet: ROW } }
  const merged = withRates(null, stored)

  expect(ratesFor(merged ?? { multiplier: 1, models: {} }, 'claude-sonnet-5-5'))
    .toEqual({ input: 9, output: 15, cacheRead: 0.3, cacheWrite: 3.75 })
})

test('a typed row replaces a file row that differs only by case', () => {
  const file = parsePricing({ models: { Sonnet: ROW } })

  if (file === null) {
    throw new Error('the file should parse')
  }

  const merged = withRates(file, { models: { sonnet: { input: 9 } } })

  if (merged === null) {
    throw new Error('the rows should merge')
  }

  // The case-insensitive lookup must find the typed row, not the file's.
  expect(ratesFor(merged, 'sonnet')?.input).toBe(9)
  expect(Object.keys(merged.models)).toEqual(['sonnet'])
})

test('same-length substring rows resolve the same way in either order', () => {
  const one = withRates(null, { models: { ab: { input: 1 }, bc: { output: 2 }, abc: { cacheRead: 5 } } })
  const two = withRates(null, { models: { bc: { output: 2 }, ab: { input: 1 }, abc: { cacheRead: 5 } } })

  if (one === null || two === null) {
    throw new Error('the rows should merge')
  }

  // A deterministic tie-break makes `ab` the broader row `abc` inherits from.
  expect(ratesFor(one, 'abc')).toEqual(ratesFor(two, 'abc'))
  expect(ratesFor(one, 'abc')?.input).toBe(1)
})

test('a record retyped for a rate typed under another unit moves as a whole', () => {
  const stored = { models: { m: { input: 3, output: 15 } }, fallback: { input: 2 }, currency: 'usd' as const }
  const yuan = retyped(stored, 'cny', 7.2)

  expect(yuan.currency).toBe('cny')
  expect(yuan.models?.m?.input).toBe(21.6)
  expect(yuan.models?.m?.output).toBe(108)
  expect(yuan.fallback?.input).toBe(14.4)
  // Back again: twelve significant digits, so the float tail does not stay.
  expect(retyped(yuan, 'usd', 7.2).models?.m?.input).toBe(3)
  // A record saved before the unit was kept is read as already in the unit
  // chosen, so nothing moves under the person typing.
  expect(retyped({ models: { m: { input: 3 } } }, 'cny', 7.2)).toEqual({ models: { m: { input: 3 } }, currency: 'cny' })
  expect(retyped({ models: { m: { input: 3 } } }, 'usd', 7.2).currency).toBe('usd')
})

test('typing one rate keeps another model already in the record', () => {
  const stored: StoredPricing = {
    models: { opus: { output: 25 } },
    fallback: { input: 5 },
    currency: 'usd',
  }

  const next = withTypedRate(stored, 'sonnet', 'input', 3, 'usd', 7.2)

  expect(next.models?.opus).toEqual({ output: 25 })
  expect(next.models?.sonnet).toEqual({ input: 3 })
  expect(next.fallback).toEqual({ input: 5 })
  expect(next.currency).toBe('usd')
})

test('typing a rate under another unit moves the whole record first', () => {
  const stored: StoredPricing = {
    models: { opus: { input: 5 } },
    currency: 'usd',
  }

  const next = withTypedRate(stored, 'sonnet', 'input', 21.6, 'cny', 7.2)

  expect(next.currency).toBe('cny')
  // The old row was in dollars: $5 becomes ¥36, while the typed ¥21.6 stays.
  expect(next.models?.opus?.input).toBe(36)
  expect(next.models?.sonnet?.input).toBe(21.6)
})

test('a file declares its currency, and the factor converts both ways', () => {
  const usd = parsePricing({ models: { sonnet: ROW } })
  const yuan = parsePricing({ currency: 'cny', models: { sonnet: ROW } })

  if (usd === null || yuan === null) {
    throw new Error('both files should parse')
  }

  expect(usd.currency).toBe('usd')
  expect(yuan.currency).toBe('cny')
  expect(factorFor(usd, 'cny', 7.2)).toBe(7.2)
  expect(factorFor(yuan, 'usd', 7.2)).toBe(1 / 7.2)
  expect(factorFor(yuan, 'cny', 7.2)).toBe(1)
  expect(factorFor(usd, 'usd', 7.2)).toBe(1)
  expect(factorFor(null, 'cny', 7.2)).toBe(1)

  const inDollars = withRates(yuan, null, 'usd', 7.2)
  const charged = inDollars === null ? null : ratesFor(inDollars, 'claude-sonnet-5-5')

  expect(Math.abs((charged?.input ?? 0) - 3 / 7.2) < 1e-9).toBe(true)
})

test('typing a rate replaces an existing key that differs only by case', () => {
  const first = withTypedRate(null, 'claude-sonnet', 'input', 3, 'usd', 7.2)
  const second = withTypedRate(first, 'Claude-Sonnet', 'output', 15, 'usd', 7.2)
  const third = withTypedRate(second, 'claude-sonnet', 'input', 9, 'usd', 7.2)

  expect(Object.keys(third.models ?? {})).toEqual(['claude-sonnet'])
  expect(third.models?.['claude-sonnet']).toEqual({ input: 9, output: 15 })

  const merged = withRates(null, third, 'usd', 7.2)

  expect(ratesFor(merged ?? { multiplier: 1, models: {} }, 'claude-sonnet')?.input).toBe(9)
  expect(ratesFor(merged ?? { multiplier: 1, models: {} }, 'claude-sonnet')?.output).toBe(15)
})

test('ratesFor resolves same-length substring rows identically regardless of file key order', () => {
  const first = parsePricing({ models: { ab: { ...ROW, input: 1 }, bc: { ...ROW, input: 2 } } })
  const second = parsePricing({ models: { bc: { ...ROW, input: 2 }, ab: { ...ROW, input: 1 } } })

  if (first === null || second === null) {
    throw new Error('both files should parse')
  }

  expect(ratesFor(first, 'abc')).toEqual(ratesFor(second, 'abc'))
  expect(ratesFor(first, 'abc')?.input).toBe(1)
})
