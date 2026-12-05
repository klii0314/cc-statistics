import { expect, test } from 'claude-code/testing'

import { READING_SHAPE } from '../hooks/reading'
import { BAND } from './fixtures'

const READING = {
  ttftMs: 1240,
  tps: 52.3,
  sessionUsd: 0.0421,
  turnUsd: 0.0042,
  isStreaming: false,
  usage: {
    'claude-sonnet-5-5': {
      input_tokens: 174_000,
      output_tokens: 42_000,
      cache_read_input_tokens: 1_326_000,
      cache_creation_input_tokens: 0,
    },
  },
  turnUsage: {
    'claude-sonnet-5-5': {
      input_tokens: 2_000,
      output_tokens: 1_000,
      cache_read_input_tokens: 18_000,
      cache_creation_input_tokens: 0,
    },
  },
  pricedBy: 'ledger',
  customUsd: 0,
  updateVersion: '0.5.3',
  isUpdating: false,
  fields: { ttft: true, tps: true, tokens: true, cache: true, turn: true, session: true },
  isMenuOpen: false,
  rates: null,
  model: 'claude-sonnet-5-5',
  currency: 'usd',
  exchangeRate: 7.2,
  drafts: {},
}

test('the band draws TTFT, TPS, tokens, cache and cost on every surface', async ($, on) => {
  // What the mod's atom reads: the stored value and the version it stands at.
  on('state.get', () => ({
    value: { value: { shape: READING_SHAPE, value: READING }, version: 1 },
  }))

  for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
    const ui = await $.ui.mount({ ...BAND, surface })

    expect((await ui.find({ type: 'Text', text: /TTFT/ }))?.text).toBe('TTFT ')
    expect((await ui.find({ type: 'Text', text: /1\.24s/ }))?.text).toBe('1.24s')
    expect((await ui.find({ type: 'Text', text: /52\.3 token\/s/ }))?.text).toBe('52.3 token/s')
    expect((await ui.find({ type: 'Text', text: /1\.54M/ }))?.text).toBe('1.54M')
    expect((await ui.find({ type: 'Text', text: /88\.40%/ }))?.text).toBe('88.40%')
    expect((await ui.find({ type: 'Text', text: /\$0\.0042/ }))?.text).toBe('$0.0042')
    expect((await ui.find({ type: 'Text', text: /\$0\.0421/ }))?.text).toBe('$0.0421')
    expect(await ui.find({ type: 'Button', key: 'update' })).toBeDefined()
    await ui.unmount()
  }
})

test('the stats are Text siblings in one Box, not a column', async ($, on) => {
  on('state.get', () => ({
    value: { value: { shape: READING_SHAPE, value: READING }, version: 1 },
  }))

  // A fragment in the tree is laid out as a column on the desktop surface, so
  // the wide row must hold plain Text children only.
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  const tree = await ui.drawn()

  expect(tree.type).toBe('Box')

  const children = tree.type === 'Box' ? tree.children ?? [] : []
  expect(children).toHaveLength(16)

  for (const child of children.slice(1, 15)) {
    expect(typeof child === 'string' || child.type === 'Text').toBe(true)
  }
  await ui.unmount()
})

test('a narrow band moves the costs to a second line', async ($, on) => {
  on('state.get', () => ({
    value: { value: { shape: READING_SHAPE, value: READING }, version: 1 },
  }))

  const ui = await $.ui.mount({
    ...BAND,
    surface: 'desktop',
    props: { ...BAND.props, bodyColumns: 40 },
  })

  expect((await ui.find({ type: 'Text', text: /1\.54M/ }))?.text).toBe('1.54M')
  expect((await ui.find({ type: 'Text', text: /\$0\.0421/ }))?.text).toBe('$0.0421')
  await ui.unmount()
})

test('costs priced from the plugin rates show the symbol', async ($, on) => {
  on('state.get', () => ({
    value: {
      value: {
        shape: READING_SHAPE,
        value: { ...READING, pricedBy: 'custom', customUsd: 0.0042 },
      },
      version: 1,
    },
  }))

  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })

  expect((await ui.find({ type: 'Text', text: /\$0\.0042/ }))?.text).toBe('$0.0042')
  expect((await ui.find({ type: 'Text', text: /\$0\.0421/ }))?.text).toBe('$0.0421')
  await ui.unmount()
})

test('tokens keep two decimals', async ($, on) => {
  on('state.get', () => ({
    value: {
      value: {
        shape: READING_SHAPE,
        value: {
          ...READING,
          usage: {
            'claude-sonnet-5-5': {
              input_tokens: 100_000,
              output_tokens: 110_000,
              cache_read_input_tokens: 51_900_000,
              cache_creation_input_tokens: 0,
            },
          },
        },
      },
      version: 1,
    },
  }))

  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })

  expect((await ui.find({ type: 'Text', text: /52\.11M/ }))?.text).toBe('52.11M')
  await ui.unmount()
})

test('before anything is measured the row shows dashes', async $ => {
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })

  expect((await ui.find({ type: 'Text', text: /^—$/ }))?.text).toBe('—')
  await ui.unmount()
})

test('the currency switch converts the ledger costs at the exchange rate', async ($, on) => {
  on('state.get', () => ({
    value: {
      value: { shape: READING_SHAPE, value: { ...READING, currency: 'cny' } },
      version: 1,
    },
  }))

  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })

  // 0.0042 * 7.2 = 0.03024, 0.0421 * 7.2 = 0.30312
  expect((await ui.find({ type: 'Text', text: /¥0\.0302/ }))?.text).toBe('¥0.0302')
  expect((await ui.find({ type: 'Text', text: /¥0\.30/ }))?.text).toBe('¥0.30')
  await ui.unmount()
})

test('the menu holds the exchange rate field and the reset', async ($, on) => {
  on('state.get', () => ({
    value: {
      value: { shape: READING_SHAPE, value: { ...READING, isMenuOpen: true, currency: 'cny' } },
      version: 1,
    },
  }))

  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })

  expect(await ui.find({ key: 'fx' })).toBeDefined()
  expect(await ui.find({ type: 'Button', key: 'reset-rates' })).toBeDefined()
  await ui.unmount()
})

test('with dollars chosen the exchange rate field stays away', async ($, on) => {
  on('state.get', () => ({
    value: {
      value: { shape: READING_SHAPE, value: { ...READING, isMenuOpen: true } },
      version: 1,
    },
  }))

  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })

  expect(await ui.find({ key: 'fx' })).toBeUndefined()
  await ui.unmount()
})

test('the menu holds the rate fields', async ($, on) => {
  on('state.get', () => ({
    value: {
      value: { shape: READING_SHAPE, value: { ...READING, isMenuOpen: true } },
      version: 1,
    },
  }))

  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })

  expect(await ui.find({ key: 'rate-input' })).toBeDefined()
  expect(await ui.find({ key: 'rate-cacheRead' })).toBeDefined()
  expect(await ui.find({ type: 'Button', key: 'cur-cny' })).toBeDefined()
  expect((await ui.find({ type: 'Text', text: /\/ 1M tokens/ }))?.text).toBe('claude-sonnet-5-5 · / 1M tokens')
  await ui.unmount()
})

test('the rate fields show the rate in force', async ($, on) => {
  on('state.get', () => ({
    value: {
      value: {
        shape: READING_SHAPE,
        value: {
          ...READING,
          isMenuOpen: true,
          rates: { models: { 'claude-sonnet-5-5': { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } } },
        },
      },
      version: 1,
    },
  }))

  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })

  expect((await ui.find({ key: 'rate-input' }))?.text).toContain('3')
  expect((await ui.find({ key: 'rate-cacheWrite' }))?.text).toContain('3.75')
  await ui.unmount()
})

test('a field turned off draws nothing of itself', async ($, on) => {
  on('state.get', () => ({
    value: {
      value: {
        shape: READING_SHAPE,
        value: {
          ...READING,
          fields: { ...READING.fields, ttft: false },
        },
      },
      version: 1,
    },
  }))

  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })

  expect(await ui.find({ type: 'Text', text: /TTFT/ })).toBeUndefined()
  expect((await ui.find({ type: 'Text', text: /TPS/ }))?.text).toBe('   TPS ')
  await ui.unmount()
})

test('costs priced by the plugin follow the chosen currency', async ($, on) => {
  on('state.get', () => ({
    value: {
      value: {
        shape: READING_SHAPE,
        value: { ...READING, pricedBy: 'custom', currency: 'cny', customUsd: 0.0042 },
      },
      version: 1,
    },
  }))

  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })

  expect((await ui.find({ type: 'Text', text: /¥0\.0042/ }))?.text).toBe('¥0.0042')
  expect((await ui.find({ type: 'Text', text: /¥0\.0421/ }))?.text).toBe('¥0.0421')
  await ui.unmount()
})

test('no newer version means no update button', async ($, on) => {
  on('state.get', () => ({
    value: {
      value: { shape: READING_SHAPE, value: { ...READING, updateVersion: null } },
      version: 1,
    },
  }))

  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })

  expect(await ui.find({ type: 'Button', key: 'update' })).toBeUndefined()
  await ui.unmount()
})

test('a survey holds the band', async $ => {
  const ui = await $.ui.mount({
    ...BAND,
    surface: 'desktop',
    props: { ...BAND.props, hasSurvey: true },
  })

  expect(await ui.find({ type: 'Text', text: /TTFT/ })).toBeUndefined()
  await ui.unmount()
})

test('the menu lists what each model moved and cost', async ($, on) => {
  on('state.get', () => ({
    value: {
      value: {
        shape: READING_SHAPE,
        value: {
          ...READING,
          isMenuOpen: true,
          pricedBy: 'custom',
          rates: {
            models: {
              'claude-sonnet-5-5': { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
              'claude-opus-5-5': { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
            },
          },
          usage: {
            'claude-sonnet-5-5': {
              input_tokens: 1_000_000,
              output_tokens: 0,
              cache_read_input_tokens: 0,
              cache_creation_input_tokens: 0,
            },
            'claude-opus-5-5': {
              input_tokens: 2_000_000,
              output_tokens: 0,
              cache_read_input_tokens: 0,
              cache_creation_input_tokens: 0,
            },
          },
        },
      },
      version: 1,
    },
  }))

  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })

  expect((await ui.find({ type: 'Text', text: /^by model$/ }))?.text).toBe('by model')
  expect((await ui.find({ type: 'Text', text: /claude-opus-5-5 {2}2\.00M {2}\$10\.00/ }))?.text)
    .toBe('claude-opus-5-5  2.00M  $10.00')
  expect((await ui.find({ type: 'Text', text: /claude-sonnet-5-5 {2}1\.00M {2}\$3\.00/ }))?.text)
    .toBe('claude-sonnet-5-5  1.00M  $3.00')
  await ui.unmount()
})

test('the update button says it is working', async ($, on) => {
  on('state.get', () => ({
    value: {
      value: { shape: READING_SHAPE, value: { ...READING, isUpdating: true } },
      version: 1,
    },
  }))

  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  const button = await ui.find({ type: 'Button', key: 'update' })

  expect((button as { props?: { label?: string } } | undefined)?.props?.label).toBe('updating…')
  await ui.unmount()
})
