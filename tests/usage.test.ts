import { expect, test } from 'claude-code/testing'

import { parsePricing } from '../hooks/pricing'
import { addUsage, estimateTokens, legacyTable, mergeTables, priceUsage, readCounts, readTable, totalsOf } from '../hooks/usage'

const COUNTS = {
  input_tokens: 100,
  output_tokens: 200,
  cache_read_input_tokens: 1_000,
  cache_creation_input_tokens: 50,
}

test('a response joins its own model\'s row, kind by kind', () => {
  const once = addUsage({}, { model: 'claude-opus-5-5', ...COUNTS })
  const twice = addUsage(once, { model: 'claude-opus-5-5', ...COUNTS })
  const other = addUsage(twice, { model: 'claude-sonnet-5-5', ...COUNTS })

  expect(twice['claude-opus-5-5']?.input_tokens).toBe(200)
  expect(twice['claude-opus-5-5']?.cache_creation_input_tokens).toBe(100)
  expect(Object.keys(other)).toEqual(['claude-opus-5-5', 'claude-sonnet-5-5'])
  expect(other['claude-sonnet-5-5']?.output_tokens).toBe(200)
})

test('the display totals fold the three prompt kinds into input', () => {
  const table = addUsage({}, { model: 'm', ...COUNTS })
  const totals = totalsOf(table)

  expect(totals.input).toBe(1_150)
  expect(totals.cached).toBe(1_000)
  expect(totals.output).toBe(200)
})

test('each model is priced at its own row, cache writes included', () => {
  const pricing = parsePricing({
    models: {
      opus: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
      sonnet: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
    },
  })

  if (pricing === null) {
    throw new Error('the table should parse')
  }

  const table = {
    'claude-opus-5-5': { ...COUNTS, input_tokens: 1_000_000, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    'claude-sonnet-5-5': { ...COUNTS, input_tokens: 0, output_tokens: 1_000_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
  }
  const usd = priceUsage(table, pricing)

  // Opus's million input at 5, Sonnet's million output at 15: neither row
  // touches the other's tokens.
  expect(Math.abs(usd - 20) < 1e-9).toBe(true)
})

test('the cacheWrite rate moves the cost', () => {
  const base = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 }
  const table = { m: { ...COUNTS, input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 1_000_000 } }
  const cheap = parsePricing({ models: { m: base } })
  const dear = parsePricing({ models: { m: { ...base, cacheWrite: 7.5 } } })

  if (cheap === null || dear === null) {
    throw new Error('the tables should parse')
  }

  expect(Math.abs(priceUsage(table, cheap) - 3.75) < 1e-9).toBe(true)
  expect(Math.abs(priceUsage(table, dear) - 7.5) < 1e-9).toBe(true)
})

test('a model no row matches costs zero, the rest still price', () => {
  const pricing = parsePricing({ models: { sonnet: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } } })

  if (pricing === null) {
    throw new Error('the table should parse')
  }

  const table = {
    'claude-sonnet-5-5': { ...COUNTS, input_tokens: 1_000_000, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    'gpt-other': COUNTS,
  }

  expect(Math.abs(priceUsage(table, pricing) - 3) < 1e-9).toBe(true)
})

test('two tables merge model by model', () => {
  const a = addUsage({}, { model: 'm', ...COUNTS })
  const b = addUsage(addUsage({}, { model: 'm', ...COUNTS }), { model: 'n', ...COUNTS })
  const merged = mergeTables(a, b)

  expect(merged['m']?.output_tokens).toBe(400)
  expect(merged['n']?.input_tokens).toBe(100)
})

test('an older save\'s totals fold into the saved model\'s row', () => {
  const table = legacyTable({ input: 1_150, cached: 1_000, output: 200 }, 'claude-sonnet-5-5')
  const totals = totalsOf(table)

  expect(table['claude-sonnet-5-5']?.input_tokens).toBe(150)
  expect(table['claude-sonnet-5-5']?.cache_creation_input_tokens).toBe(0)
  expect(totals).toEqual({ input: 1_150, cached: 1_000, output: 200 })
})

test('an older save with a model id no row can hold folds into unknown', () => {
  const table = legacyTable({ input: 10, cached: 4, output: 2 }, '__proto__')

  expect(Object.keys(table)).toEqual(['unknown'])
  expect(table.unknown?.input_tokens).toBe(6)
  expect(table.unknown?.output_tokens).toBe(2)
})

test('the live estimate weights CJK near a token a character', () => {
  expect(estimateTokens('abcd')).toBe(1)
  expect(estimateTokens('你好世界')).toBe(4)
  expect(estimateTokens('你好 abcd')).toBe(3.25)
  expect(estimateTokens('')).toBe(0)
})

test('a stored table reads back row by row, a malformed row left out', () => {
  const table = readTable({ good: COUNTS, bad: { input_tokens: 1 } })

  expect(table !== null && Object.keys(table)).toEqual(['good'])
  expect(readTable(null)).toBeNull()
  expect(readTable([])).toBeNull()
  expect(readCounts({ ...COUNTS, output_tokens: -1 })).toBeNull()
  expect(readCounts({ ...COUNTS, input_tokens: Number.NaN })).toBeNull()
})

test('a prototype key is not a model row', () => {
  const raw = JSON.parse(`{"__proto__":${JSON.stringify(COUNTS)},"good":${JSON.stringify(COUNTS)}}`)
  const table = readTable(raw)

  expect(table !== null && Object.keys(table)).toEqual(['good'])
})

test('a live response missing a cache count adds only what it has', () => {
  // A relay may map OpenAI usage and omit a field this plugin knows.
  const partial = {
    model: 'm',
    input_tokens: 100,
    output_tokens: 50,
    cache_read_input_tokens: 0,
  } as unknown as Parameters<typeof addUsage>[1]

  const table = addUsage({}, partial)

  expect(table.m).toEqual({
    input_tokens: 100,
    output_tokens: 50,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
  })
})

test('a response on an inherited Object name is not counted', () => {
  // `valueOf` would read a function off the prototype as the previous counts.
  const table = addUsage({}, { model: 'valueOf', ...COUNTS })

  expect(table).toEqual({})
  expect(totalsOf(table)).toEqual({ input: 0, cached: 0, output: 0 })
})

test('a response on a prototype key is not counted', () => {
  // Reading the row would take the table's prototype for the previous counts
  // and turn every sum into NaN, so the response is left out altogether.
  const table = addUsage({}, { model: '__proto__', ...COUNTS })

  expect(Object.keys(table)).toEqual([])
  expect(totalsOf(table)).toEqual({ input: 0, cached: 0, output: 0 })
})