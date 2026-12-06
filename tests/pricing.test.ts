import { expect, test } from 'claude-code/testing'

import { costOf, factorFor, hasRates, parsePricing, ratesFor, retyped, withRates } from '../hooks/pricing'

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
