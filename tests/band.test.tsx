import { expect, test } from 'claude-code/testing'

import { READING_SHAPE } from '../hooks/reading'
import { packStats } from '../hooks/view'
import { BAND } from './fixtures'

const READING = {
  ttftMs: 1240,
  tps: 52.3,
  sessionCost: 0.0421,
  turnCost: 0.0042,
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

const RATES = { models: { 'claude-sonnet-5-5': { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } } }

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
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop', props: { ...BAND.props, bodyColumns: 120 } })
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

  // Three packed reading lines; the update button does not fit beside the
  // last one at 40 columns, so it gets its own aligned line.
  const tree = await ui.drawn()
  expect(tree.type === 'Box' ? tree.children?.length : 0).toBe(4)
  await ui.unmount()
})

test('narrow readings pack into lines that stay inside the width', () => {
  const cells = [
    { key: 'ttft', label: 'TTFT', value: '1.24s', color: 'claude', width: 10 },
    { key: 'tps', label: 'TPS', value: '52.3 token/s', color: 'claude', width: 16 },
    { key: 'tokens', label: 'tokens', value: '1.54M', color: 'claude', width: 12 },
    { key: 'cache', label: 'cache', value: '88.40%', color: 'suggestion', width: 12 },
    { key: 'turn', label: 'turn', value: '$0.0042', color: 'warning', width: 12 },
    { key: 'session', label: 'session', value: '$0.0421', color: 'success', width: 15 },
  ]
  const indent = 5
  const wide = packStats(cells, 80, indent)
  const narrow = packStats(cells, 40, indent)

  // At 80 the first five fit and the session follows; at 40 they pair up.
  expect(wide.map(line => line.length)).toEqual([5, 1])
  expect(narrow.map(line => line.length)).toEqual([2, 2, 2])

  for (const line of narrow) {
    const width = indent + line.reduce((n, cell, index) => n + (index === 0 ? 0 : 2) + cell.width, 0)
    expect(width).toBeLessThanOrEqual(40)
  }

  // Short readings (TTFT/TPS still waiting) fit all six on an 80-column line.
  const short = [
    { key: 'ttft', label: 'TTFT', value: '—', color: 'claude', width: 6 },
    { key: 'tps', label: 'TPS', value: '—', color: 'claude', width: 5 },
    { key: 'tokens', label: 'tokens', value: '148.61M', color: 'claude', width: 14 },
    { key: 'cache', label: 'cache', value: '99.10%', color: 'suggestion', width: 12 },
    { key: 'turn', label: 'turn', value: '$0.00', color: 'warning', width: 10 },
    { key: 'session', label: 'session', value: '$7.81', color: 'success', width: 13 },
  ]

  expect(packStats(short, 80, indent).map(line => line.length)).toEqual([6])

  // The rendered indent is wider than the test's 5 (the menu button's pill);
  // at 78 columns the five shorter readings still fit with `turn`, leaving
  // only `session` for line two.
  const renderedIndent = 7
  const screenshot = [
    { key: 'ttft', label: 'TTFT', value: '2.41s', color: 'claude', width: 10 },
    { key: 'tps', label: 'TPS', value: '211 token/s', color: 'claude', width: 15 },
    { key: 'tokens', label: 'tokens', value: '60.27k', color: 'claude', width: 13 },
    { key: 'cache', label: 'cache', value: '50.05%', color: 'suggestion', width: 12 },
    { key: 'turn', label: 'turn', value: '$0.0302', color: 'warning', width: 12 },
    { key: 'session', label: 'session', value: '$0.0316', color: 'success', width: 15 },
  ]

  expect(packStats(short, 78, renderedIndent).map(line => line.length)).toEqual([6])
  expect(packStats(screenshot, 78, renderedIndent).map(line => line.length)).toEqual([5, 1])
})

test('a narrow menu stacks its controls and keeps every field reachable', async ($, on) => {
  on('state.get', () => ({
    value: {
      value: { shape: READING_SHAPE, value: { ...READING, isMenuOpen: true, currency: 'cny' } },
      version: 1,
    },
  }))

  const ui = await $.ui.mount({
    ...BAND,
    surface: 'desktop',
    props: { ...BAND.props, bodyColumns: 40 },
  })

  // The toggles, currency/model row and rate fields all survive the stacked
  // narrow layout; the fx field appears under ¥.
  for (const key of [
    'f-ttft', 'f-session', 'cur-usd', 'cur-cny', 'model', 'fx', 'reset-rates',
    'rate-input', 'rate-output', 'rate-cacheRead', 'rate-cacheWrite',
  ]) {
    expect(await ui.find({ key })).toBeDefined()
  }

  await ui.unmount()
})

test('a narrow menu drops the by-model section when rows are tight', async ($, on) => {
  on('state.get', () => ({
    value: {
      value: { shape: READING_SHAPE, value: { ...READING, isMenuOpen: true } },
      version: 1,
    },
  }))

  const tight = await $.ui.mount({
    ...BAND,
    surface: 'desktop',
    props: { ...BAND.props, bodyColumns: 40, maxRows: 8 },
  })

  expect(await tight.find({ type: 'Text', text: /^by model$/ })).toBeUndefined()
  await tight.unmount()

  const roomy = await $.ui.mount({
    ...BAND,
    surface: 'desktop',
    props: { ...BAND.props, bodyColumns: 40, maxRows: 12 },
  })
  expect(await roomy.find({ type: 'Text', text: /^by model$/ })).toBeDefined()
  await roomy.unmount()
})

test('the update button counts toward the width the wide row needs', async ($, on) => {
  on('state.get', () => ({
    value: { value: { shape: READING_SHAPE, value: READING }, version: 1 },
  }))

  // The six readings need 92 columns, the button 13 more than a blank slot:
  // at 100 the costs move to the second line rather than overflow.
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  const tree = await ui.drawn()

  expect(tree.type === 'Box' ? tree.children?.length : 0).toBe(2)
  await ui.unmount()
})

test('the update button moves down when only its text would fit', async ($, on) => {
  on('state.get', () => ({
    value: { value: { shape: READING_SHAPE, value: READING }, version: 1 },
  }))

  // The readings use 94 columns. A gap, 12 letters and the button's two
  // edges need 16 more columns.
  for (const bodyColumns of [108, 110]) {
    const ui = await $.ui.mount({ ...BAND, surface: 'desktop', props: { ...BAND.props, bodyColumns } })
    const actionLine = await ui.find({ key: 'action-line' })
    expect(actionLine !== undefined).toBe(bodyColumns < 110)
    expect(await ui.find({ key: 'update' })).toBeDefined()
    await ui.unmount()
  }
})

test('a band with no width to go by draws the two-line row', async ($, on) => {
  on('state.get', () => ({
    value: { value: { shape: READING_SHAPE, value: READING }, version: 1 },
  }))

  // A surface that does not say how wide it is.
  const props = { ...BAND.props }
  delete (props as { bodyColumns?: number }).bodyColumns

  const ui = await $.ui.mount({ ...BAND, surface: 'desktop', props })
  const tree = await ui.drawn()

  expect(tree.type === 'Box' ? tree.children?.length : 0).toBe(2)
  expect((await ui.find({ type: 'Text', text: /\$0\.0421/ }))?.text).toBe('$0.0421')
  await ui.unmount()
})

test('costs priced from the plugin rates show the symbol', async ($, on) => {
  on('state.get', () => ({
    value: {
      value: {
        shape: READING_SHAPE,
        value: { ...READING, pricedBy: 'custom' },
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

test('a long model name gives way on a narrow band', async ($, on) => {
  on('state.get', () => ({
    value: {
      value: {
        shape: READING_SHAPE,
        value: { ...READING, isMenuOpen: true, model: 'claude-sonnet-5-5-20260101-preview' },
      },
      version: 1,
    },
  }))

  const ui = await $.ui.mount({
    ...BAND,
    surface: 'desktop',
    props: { ...BAND.props, bodyColumns: 40 },
  })

  // Eight characters are left for the name on this width, the last one `…`.
  expect((await ui.find({ type: 'Text', text: /\/ 1M tokens/ }))?.text).toBe('claude-… · / 1M tokens')
  await ui.unmount()
})

test('the rate fields show the rate in force', async ($, on) => {
  on('state.get', () => ({
    value: {
      value: {
        shape: READING_SHAPE,
        value: { ...READING, isMenuOpen: true, rates: RATES },
      },
      version: 1,
    },
  }))

  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })

  expect((await ui.find({ key: 'rate-input' }))?.text).toContain('3')
  expect((await ui.find({ key: 'rate-cacheWrite' }))?.text).toContain('3.75')
  await ui.unmount()
})

test('a rate typed in dollars shows in yuan under ¥', async ($, on) => {
  on('state.get', () => ({
    value: {
      value: {
        shape: READING_SHAPE,
        value: {
          ...READING,
          isMenuOpen: true,
          currency: 'cny',
          rates: { ...RATES, currency: 'usd' },
        },
      },
      version: 1,
    },
  }))

  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })

  // $3 per million typed under $, shown as ¥21.6 under ¥ — not ¥3.
  expect((await ui.find({ key: 'rate-input' }))?.text).toContain('21.6')
  await ui.unmount()
})

test('a draft typed for another model is not drawn', async ($, on) => {
  on('state.get', () => ({
    value: {
      value: {
        shape: READING_SHAPE,
        value: {
          ...READING,
          isMenuOpen: true,
          rates: RATES,
          drafts: { model: 'claude-opus-5-5', input: '9' },
        },
      },
      version: 1,
    },
  }))

  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })

  // The field shows the rate in force for the model on screen; the half-typed
  // value for the other model waits until that model is shown again.
  expect((await ui.find({ key: 'rate-input' }))?.text).toContain('3')
  expect((await ui.find({ key: 'rate-input' }))?.text).not.toContain('9')
  await ui.unmount()
})

test('a draft typed for the model on screen is drawn', async ($, on) => {
  on('state.get', () => ({
    value: {
      value: {
        shape: READING_SHAPE,
        value: {
          ...READING,
          isMenuOpen: true,
          rates: RATES,
          drafts: { model: 'claude-sonnet-5-5', input: '9' },
        },
      },
      version: 1,
    },
  }))

  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })

  expect((await ui.find({ key: 'rate-input' }))?.text).toContain('9')
  await ui.unmount()
})

test('Enter saves the rate of the model on screen, not a draft typed for another', async ($, on) => {
  // A row that lives in the test: a response on another model changes it under
  // the half-typed value, and the store records what Enter saves.
  let value: unknown = {
    ...READING,
    isMenuOpen: true,
    rates: {
      models: {
        'claude-sonnet-5-5': { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
        'claude-opus-5-5': { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
      },
    },
    drafts: { model: 'claude-sonnet-5-5', input: '9' },
  }
  let version = 1
  const store = new Map<string, unknown>()

  on('state.get', () => ({ value: { value: { shape: READING_SHAPE, value }, version } }))
  on('state.set', (_$, e) => {
    value = (e as { value?: { value?: unknown } }).value?.value ?? value
    version += 1

    return { value: { isSet: true, version } }
  })
  on('store.get', (_$, e) => ({ value: store.get(e.key) ?? null }))
  on('store.set', (_$, e) => {
    store.set(e.key, e.value)

    return { value: undefined }
  })
  on('store.delete', (_$, e) => {
    store.delete(e.key)

    return { value: undefined }
  })
  on('store.keys', () => ({ value: [...store.keys()] }))
  on('ui.toast', () => ({ value: undefined }))
  on('fs.exists', () => ({ value: false }))

  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })

  // A response on another model arrives while the value is half typed.
  value = { ...(value as object), model: 'claude-opus-5-5' }
  await ui.redraw()

  expect((await ui.find({ key: 'rate-input' }))?.text).toContain('5')
  expect((await ui.find({ key: 'rate-input' }))?.text).not.toContain('9')

  await ui.input({ key: 'rate-input', text: '5' })

  const saved = store.get('settings') as { rates?: { models?: Record<string, Record<string, number>> } } | undefined

  // Opus's row was saved as the field showed it, and the half-typed value
  // for sonnet never reached the store.
  expect(saved?.rates?.models?.['claude-opus-5-5']).toMatchObject({ input: 5 })
  expect(saved?.rates?.models?.['claude-sonnet-5-5']).toMatchObject({ input: 3 })
  expect(JSON.stringify(saved)).not.toContain('"input":9')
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
  // The first reading that shows starts the row flush.
  expect((await ui.find({ type: 'Text', text: /TPS/ }))?.text).toBe('TPS ')
  await ui.unmount()
})

test('the second line starts flush with its first reading showing', async ($, on) => {
  on('state.get', () => ({
    value: {
      value: {
        shape: READING_SHAPE,
        value: {
          ...READING,
          fields: { ...READING.fields, turn: false },
        },
      },
      version: 1,
    },
  }))

  const ui = await $.ui.mount({
    ...BAND,
    surface: 'desktop',
    props: { ...BAND.props, bodyColumns: 40 },
  })

  expect((await ui.find({ type: 'Text', text: /session/ }))?.text).toBe('session ')
  await ui.unmount()
})

test('costs priced by the plugin follow the chosen currency', async ($, on) => {
  on('state.get', () => ({
    value: {
      value: {
        shape: READING_SHAPE,
        value: { ...READING, pricedBy: 'custom', currency: 'cny' },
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
  expect((await ui.find({ type: 'Text', text: /claude-opus-5-5 +2\.00M {2}\$10\.00/ }))?.text)
    .toBe('claude-opus-5-5    2.00M  $10.00')
  expect((await ui.find({ type: 'Text', text: /claude-sonnet-5-5 +1\.00M {2}\$3\.00/ }))?.text)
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

test('narrow lines separate adjacent readings with two spaces, matching packStats', async ($, on) => {
  on('state.get', () => ({
    value: { value: { shape: READING_SHAPE, value: READING }, version: 1 },
  }))

  const ui = await $.ui.mount({
    ...BAND,
    surface: 'desktop',
    props: { ...BAND.props, bodyColumns: 78 },
  })
  // Text nodes lose their JSX keys when serialized. Check the rendered
  // neighbors so a missing separator or a misplaced line break fails too.
  const first = await ui.find({ key: 'line-0' })
  expect(first?.text).toContain('TTFT 1.24s  TPS 52.3 token/s')
  await ui.unmount()
})
