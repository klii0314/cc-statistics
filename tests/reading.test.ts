import { expect, test } from 'claude-code/testing'

import {
  count,
  displayWidth,
  EMPTY,
  fitText,
  formatRate,
  money,
  percent,
  rate,
  seconds,
  speedOf,
  turnDelta,
  withCurrency,
  withRateDraft,
} from '../hooks/reading'

test('switching units clears unsubmitted prices, keeping the exchange rate draft', () => {
  const row = withRateDraft({ ...EMPTY, model: 'opus', drafts: { fx: '7.' } }, 'input', '9')

  expect(withCurrency(row, 'usd').drafts.input).toBe('9')
  expect(withCurrency(row, 'cny').drafts).toEqual({ fx: '7.' })
})

test('costs show four decimals below a tenth and two above', () => {
  expect(money(0, '$')).toBe('$0.00')
  expect(money(0.0042, '$')).toBe('$0.0042')
  expect(money(0.5, '$')).toBe('$0.50')
  expect(money(21.6, '¥')).toBe('¥21.60')
  // A tiny nonzero figure must not read as free.
  expect(money(0.00004, '$')).toBe('<$0.0001')
  expect(money(0.00006, '$')).toBe('$0.0001')
})

test('token counts keep two decimals at k and M', () => {
  expect(count(999)).toBe('999')
  expect(count(1_500)).toBe('1.50k')
  expect(count(1_540_000)).toBe('1.54M')
  // Rounding across a unit promotes it instead of reading 1000.00 of the old one.
  expect(count(999_999)).toBe('1.00M')
  expect(count(999_999_999)).toBe('1.00B')
})

test('the cache rate is a percentage, a dash with nothing to divide', () => {
  expect(percent(884, 1_000)).toBe('88.40%')
  expect(percent(0, 0)).toBe('—')
})

test('TTFT and speed format by their own scales', () => {
  expect(seconds(1_240)).toBe('1.24s')
  expect(seconds(12_300)).toBe('12.3s')
  expect(rate(52.34)).toBe('52.3')
  expect(rate(120.4)).toBe('120')
})

test('a bursted reply is rated over the request, not the burst', () => {
  // 1000 tokens over a 5 ms stream window: the reply came in one burst, so
  // the whole 2 s request is the only window that means anything.
  expect(speedOf(1_000, 5, 2_000)).toBe(500)
  expect(speedOf(1_000, 0, 2_000)).toBe(500)
  // A real stream keeps its own window, TTFT excluded.
  expect(speedOf(500, 1_000, 1_800)).toBe(500)
  // Nothing to rate, or no request time to fall back on.
  expect(speedOf(null, 5, 2_000)).toBeNull()
  expect(speedOf(10, null, 0)).toBeNull()
})

test('a turn costs what the session gained, never less than zero', () => {
  expect(turnDelta(1, 0.5)).toBe(0.5)
  expect(turnDelta(0.5, 1)).toBe(0)
  expect(turnDelta(null, 0.5)).toBeNull()
  expect(turnDelta(0.5, null)).toBeNull()
})

test('a display width counts CJK and emoji as two cells', () => {
  expect(displayWidth('abc')).toBe(3)
  expect(displayWidth('你好')).toBe(4)
  expect(displayWidth('a你')).toBe(3)
  expect(displayWidth('☰')).toBe(2)
  expect(displayWidth('✅')).toBe(2)
  // A plain check mark is one cell, unlike a wide symbol or emoji.
  expect(displayWidth('✓')).toBe(1)
  expect(displayWidth('é')).toBe(1)
})

test('a long name is cut to its display budget, never inside a character', () => {
  expect(fitText('abcdef', 4)).toBe('abc…')
  expect(fitText('你好世界', 5)).toBe('你好…')
  expect(fitText('你好', 5)).toBe('你好')
  expect(fitText('abcdef', 6)).toBe('abcdef')
})

test('a rate field shows a converted rate without its float tail', () => {
  expect(formatRate(3 * 7.2)).toBe('21.6')
  expect(formatRate(21.6 / 7.2)).toBe('3')
  expect(formatRate(0.3)).toBe('0.3')
  expect(formatRate(1.25)).toBe('1.25')
})
