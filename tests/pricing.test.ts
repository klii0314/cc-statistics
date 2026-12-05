import { expect, test } from 'claude-code/testing'

import { costOf, factorFor, hasRates, parsePricing, ratesFor, withRates } from '../hooks/pricing'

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

test('a prototype key is not a model row', () => {
  // JSON.parse keeps `__proto__` as an own key; reading it into the table
  // would rewrite the table's prototype instead of adding a row.
  const pricing = parsePricing(JSON.parse(`{
    "models": {
      "__proto__": ${JSON.stringify(ROW)},
      "sonnet": ${JSON.stringify(ROW)}
    }
  }`))

  if (pricing === null) {
    throw new Error('the file should parse')
  }

  expect(Object.keys(pricing.models)).toEqual(['sonnet'])
})

test('the file\'s rows scale into the chosen currency, the menu\'s rows do not', () => {
  const file = parsePricing({ models: { sonnet: ROW }, fallback: { ...ROW, input: 2 } })

  if (file === null) {
    throw new Error('the file should parse')
  }

  // Under ¥ the file's dollars are converted before they are matched, so a
  // model matching the `sonnet` row is priced at 3 * 7.2, not 3.
  const yuan = withRates(file, null, 7.2)

  if (yuan === null) {
    throw new Error('the file should merge')
  }

  expect(Math.abs((ratesFor(yuan, 'claude-sonnet-5-5')?.input ?? 0) - 21.6) < 1e-9).toBe(true)
  expect(Math.abs((ratesFor(yuan, 'claude-haiku-9')?.input ?? 0) - 14.4) < 1e-9).toBe(true)

  // A row typed in the menu is already in that currency: it wins unscaled,
  // and one field saved over a file row keeps the other three at the file's
  // (converted) values.
  const menu = { models: { 'claude-sonnet-5-5': { ...ROW, input: 9 } } }
  const merged = withRates(file, menu, 7.2)

  if (merged === null) {
    throw new Error('the menu should merge')
  }

  expect(ratesFor(merged, 'claude-sonnet-5-5')?.input).toBe(9)
  expect(ratesFor(merged, 'claude-haiku-9')?.input).toBe(14.4)

  const menuFallback = withRates(file, { fallback: { ...ROW, input: 4 } }, 7.2)

  if (menuFallback === null) {
    throw new Error('the menu fallback should merge')
  }

  expect(ratesFor(menuFallback, 'claude-haiku-9')?.input).toBe(4)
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

  const inDollars = withRates(yuan, null, factorFor(yuan, 'usd', 7.2))
  const charged = inDollars === null ? null : ratesFor(inDollars, 'claude-sonnet-5-5')

  expect(Math.abs((charged?.input ?? 0) - 3 / 7.2) < 1e-9).toBe(true)
})
