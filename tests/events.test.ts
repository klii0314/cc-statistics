import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On, SessionUsage } from 'claude-code'

import { hashText } from '../hooks/keys'
import { BAND } from './fixtures'

// The ledger figures the mocks answer with; only `cost` is read by the plugin.
const USAGE = { startedAt: 0, context: {}, rateLimits: [], cost: { usd: 0 } } as unknown as SessionUsage

// The rates every test prices at: opus input 5, sonnet input 3 per million.
const RATES = {
  models: {
    opus: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
    sonnet: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  },
}

function counts(model: string, input: number, output = 0) {
  return {
    model,
    input_tokens: input,
    output_tokens: output,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
  }
}

// The store beneath the plugin: a map in memory, and the keys written and
// deleted, so a test can watch which conversation an entry lands under.
function memoryStore(on: On, entries: Record<string, unknown> = {}) {
  const map = new Map<string, unknown>(Object.entries(entries))
  const sets: string[] = []
  const deletes: string[] = []

  on('store.get', (_$, e) => ({ value: map.get(e.key) ?? null }))
  on('store.set', (_$, e) => {
    map.set(e.key, e.value)
    sets.push(e.key)

    return { value: undefined }
  })
  on('store.delete', (_$, e) => {
    map.delete(e.key)
    deletes.push(e.key)

    return { value: undefined }
  })
  on('store.keys', () => ({ value: [...map.keys()] }))

  return { sets, deletes, get: (key: string) => map.get(key) }
}

type WorldOptions = {
  opener?: string
  entries?: Record<string, unknown>
  outputTokens?: number
  /** What the engine's ledger reports, in US dollars. */
  usd?: number
  /** Have the model's own stream throw instead of answering. */
  failStream?: boolean
  /** Milliseconds to wait before each step's first token, by step index. */
  stepDelays?: number[]
}

// The world beneath the plugin: a held clock, an in-memory store holding the
// shared rates, a one-message conversation, and a step that answers a million
// input tokens on whichever model the request names.
function world(on: On, options: WorldOptions = {}) {
  const clock = mock.clock(on)
  const log = memoryStore(on, { rates: RATES, ...options.entries })

  let opener = options.opener ?? 'hello'
  const output = options.outputTokens ?? 0

  on('session.cwd', () => ({ value: '/proj' }))
  on('session.messages', () => ({ value: [{ role: 'user', text: opener, toolUses: [] }] }))
  on('session.usage', () => ({ value: { ...USAGE, cost: { usd: options.usd ?? 0 } } }))
  on('process.run', () => ({ value: { exitCode: 1, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  on('session.end', (_$, e) => ({ sessionId: e.sessionId }))
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))
  on('turn.step', async function* (_$, e) {
    if (options.failStream === true) {
      await clock.advance(100)
      throw new Error('the stream broke')
    }

    const delay = options.stepDelays?.[e.index] ?? 0

    if (delay > 0) {
      await clock.advance(delay)
    }

    yield { kind: 'text', index: 0, text: 'ok' }
    yield { kind: 'stop', stopReason: 'end_turn', usage: counts(e.model, 1_000_000, output) }

    return { turnId: e.turnId, index: e.index, answer: 'ok', toolUses: [], stopReason: 'end_turn', usage: null }
  })

  return { clock, log, setOpener: (text: string) => { opener = text } }
}

// What the band draws after the events ran: the row reads the live atom.
async function shown($: Engine, text: RegExp): Promise<string | undefined> {
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  const found = await ui.find({ type: 'Text', text })

  await ui.unmount()

  return found?.text
}

async function start($: Engine): Promise<void> {
  await $.session.start({ cwd: '/proj', surface: 'desktop', isInteractive: true })
}

async function clear($: Engine): Promise<void> {
  await $.session.end({ reason: 'clear', sessionId: 's', resume: { id: 's' } })
}

async function step($: Engine, turnId: string, index: number, model: string): Promise<void> {
  for await (const chunk of $.turn.step({ turnId, index, model, messageCount: index + 1 })) {
    void chunk
  }
}

test('a model switch prices each model at its own rates', async ($, on) => {
  const { clock } = world(on)

  await clear($)
  await start($)
  await $.turn.start({ text: 'go', turnId: 't1' })
  await step($, 't1', 0, 'claude-opus-5-5')
  await step($, 't1', 1, 'claude-sonnet-5-5')
  await clock.settle()

  // A million opus input at 5 plus a million sonnet input at 3 — not the
  // whole history at the latest model's 3.
  expect(await shown($, /\$8\.00/)).toBe('$8.00')
  expect(await shown($, /2\.00M/)).toBe('2.00M')
})

test('/clear deletes the entry and the next chat writes its own', async ($, on) => {
  const { clock, log, setOpener } = world(on)

  await clear($)
  await start($)
  await $.turn.start({ text: 'go', turnId: 't1' })
  await step($, 't1', 0, 'claude-sonnet-5-5')
  await clock.settle()

  const oldKey = log.sets.find(key => key.startsWith('reading:'))
  expect(oldKey).toBeDefined()

  await clear($)

  expect(log.deletes).toContain(oldKey as string)
  expect(await shown($, /^—$/)).toBe('—')

  // The process goes on under a new conversation: its counts must land under
  // its own key, not the ended one's.
  setOpener('a different opener')
  await $.turn.start({ text: 'go', turnId: 't2' })
  await step($, 't2', 0, 'claude-sonnet-5-5')
  await clock.settle()

  const newKey = [...log.sets].reverse().find(key => key.startsWith('reading:'))
  expect(newKey).toBeDefined()
  expect(newKey).not.toBe(oldKey)
})

test('a restored total is added once and priced at its own model\'s rates', async ($, on) => {
  const key = `reading:${hashText('/proj\nhello')}`
  const saved = {
    'claude-sonnet-5-5': {
      input_tokens: 1_000_000,
      output_tokens: 0,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    },
  }
  const { clock, setOpener } = world(on, {
    opener: 'sentinel',
    entries: { [key]: { usage: saved, customUsd: 3, model: 'claude-sonnet-5-5', savedAt: 0 } },
  })

  // The clear resets under the sentinel opener, leaving the seeded entry.
  await clear($)
  setOpener('hello')
  await start($)

  expect(await shown($, /\$3\.00/)).toBe('$3.00')

  // A live response on top: the stored million counts once, not twice.
  await $.turn.start({ text: 'go', turnId: 't1' })
  await step($, 't1', 0, 'claude-sonnet-5-5')
  await clock.settle()

  expect(await shown($, /\$6\.00/)).toBe('$6.00')
  expect(await shown($, /2\.00M/)).toBe('2.00M')
})

test('a resume keeps the entry and the cleared row reads it back', async ($, on) => {
  const { clock, log } = world(on)

  await clear($)
  await start($)
  await $.turn.start({ text: 'go', turnId: 't1' })
  await step($, 't1', 0, 'claude-sonnet-5-5')
  await clock.settle()

  const key = log.sets.find(k => k.startsWith('reading:'))
  expect(key).toBeDefined()

  const deletesBefore = log.deletes.length
  await $.session.end({ reason: 'resume', sessionId: 's', resume: { id: 's' } })

  expect(log.deletes.length).toBe(deletesBefore)
  expect(await shown($, /^—$/)).toBe('—')

  // The session taking over names the same conversation: its first turn
  // reads the stored counts back.
  await $.turn.start({ text: 'go', turnId: 't2' })
  await clock.settle()

  expect(await shown($, /\$3\.00/)).toBe('$3.00')
})

test('a same-hash entry owned by another conversation keeps its own slot', async ($, on) => {
  const base = `reading:${hashText('/proj\nhello')}`
  const foreign = {
    usage: {
      'claude-sonnet-5-5': {
        input_tokens: 1_000_000,
        output_tokens: 0,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      },
    },
    customUsd: 3,
    model: 'claude-sonnet-5-5',
    savedAt: 0,
    // The entry under this conversation's hash names a different opener: a
    // collision, or the same opener reused by two chats — either way, not
    // this conversation's counts.
    cwd: '/proj',
    opener: 'someone else entirely',
  }
  const { clock, log } = world(on, { entries: { [base]: foreign } })

  await clear($)
  await start($)
  await $.turn.start({ text: 'go', turnId: 't1' })
  await step($, 't1', 0, 'claude-sonnet-5-5')
  await clock.settle()

  // Only this conversation's own million is counted and priced; the foreign
  // entry's million is not adopted.
  expect(await shown($, /\$3\.00/)).toBe('$3.00')
  expect(await shown($, /1\.00M/)).toBe('1.00M')
  expect(log.sets).toContain(`${base}:2`)
  // The neighbour is not adopted; the prune may only rewrite its opener to a
  // digest and stamp it, never its counts.
  expect(log.get(base)).toMatchObject({
    usage: foreign.usage,
    customUsd: foreign.customUsd,
    model: foreign.model,
  })

  // /clear removes this conversation's slot, not the neighbour's.
  await clear($)
  expect(log.deletes).toContain(`${base}:2`)
  expect(log.deletes).not.toContain(base)
})

test('an entry stamped with its conversation reads back with its counts intact', async ($, on) => {
  const key = `reading:${hashText('/proj\nhello')}`
  const saved = {
    'claude-sonnet-5-5': {
      input_tokens: 1_000_000,
      output_tokens: 0,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    },
  }
  const { clock, log, setOpener } = world(on, {
    opener: 'sentinel',
    entries: {
      [key]: { usage: saved, customUsd: 3, model: 'claude-sonnet-5-5', savedAt: 0, cwd: '/proj', opener: 'hello' },
    },
  })

  await clear($)
  setOpener('hello')
  await start($)

  // The owner matches, so the same slot is used and its counts restore; the
  // claim's stamp must not overwrite them, and it migrates the opener itself
  // to a digest so the text is not kept.
  expect(await shown($, /\$3\.00/)).toBe('$3.00')
  expect(log.get(key)).toMatchObject({ usage: saved, cwd: '/proj' })
  expect((log.get(key) as { opener?: string }).opener?.startsWith('v2:')).toBe(true)
  expect(JSON.stringify(log.get(key))).not.toContain('hello')

  await $.turn.start({ text: 'go', turnId: 't1' })
  await step($, 't1', 0, 'claude-sonnet-5-5')
  await clock.settle()

  expect(await shown($, /\$6\.00/)).toBe('$6.00')
  expect(log.sets).not.toContain(`${key}:2`)
})

test('a malformed pricing.json warns once, not at every turn', async ($, on) => {
  const clock = mock.clock(on)
  memoryStore(on)
  const logs: unknown[] = []

  on('session.cwd', () => ({ value: '/proj' }))
  on('session.messages', () => ({ value: [{ role: 'user', text: 'hello', toolUses: [] }] }))
  on('session.usage', () => ({ value: { ...USAGE, cost: { usd: 0.5 } } }))
  on('process.run', () => ({ value: { exitCode: 1, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  on('session.end', (_$, e) => ({ sessionId: e.sessionId }))
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))
  on('turn.step', async function* (_$, e) {
    yield { kind: 'text', index: 0, text: 'ok' }
    yield { kind: 'stop', stopReason: 'end_turn', usage: counts(e.model, 100, 500) }

    return { turnId: e.turnId, index: e.index, answer: 'ok', toolUses: [], stopReason: 'end_turn', usage: null }
  })
  // The file is there, and it is broken.
  on('fs.exists', () => ({ value: true }))
  on('fs.read', () => ({ value: '{ not json' }))
  on('ui.log', (_$, e) => {
    logs.push(e)

    return { value: undefined }
  })

  await clear($)
  await start($)
  await $.turn.start({ text: 'go', turnId: 't1' })
  await step($, 't1', 0, 'claude-sonnet-5-5')
  await clock.settle()
  await $.turn.start({ text: 'go', turnId: 't2' })
  await clock.settle()

  // The engine's ledger prices the row while the file cannot.
  expect(await shown($, /\$0\.50/)).toBe('$0.50')
  // session.start and both turns all read the file; the complaint logs once.
  expect(logs.length).toBe(1)
  expect(JSON.stringify(logs[0])).toContain('pricing.json')
})

test('the stream dates the first token and the stop counts the speed', async ($, on) => {
  const clock = mock.clock(on)
  memoryStore(on)

  on('session.cwd', () => ({ value: '/proj' }))
  on('session.messages', () => ({ value: [{ role: 'user', text: 'hello', toolUses: [] }] }))
  on('session.usage', () => ({ value: { ...USAGE, cost: { usd: 0.5 } } }))
  on('process.run', () => ({ value: { exitCode: 1, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  on('session.end', (_$, e) => ({ sessionId: e.sessionId }))
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))
  on('turn.step', async function* (_$, e) {
    await clock.advance(800)
    yield { kind: 'text', index: 0, text: 'ok' }
    await clock.advance(1000)
    yield { kind: 'stop', stopReason: 'end_turn', usage: counts(e.model, 100, 500) }

    return { turnId: e.turnId, index: e.index, answer: 'ok', toolUses: [], stopReason: 'end_turn', usage: null }
  })

  await clear($)
  await start($)
  await $.turn.start({ text: 'go', turnId: 't1' })
  await step($, 't1', 0, 'claude-sonnet-5-5')

  expect(await shown($, /0\.80s/)).toBe('0.80s')
  // 500 output tokens over the 1s between the first token and the stop.
  expect(await shown($, /500 token\/s/)).toBe('500 token/s')
  // No rates of its own: the engine's ledger prices the row.
  expect(await shown($, /\$0\.50/)).toBe('$0.50')
})

test('pricing.json dollar rates are converted under ¥', async ($, on) => {
  const { clock } = world(on, {
    entries: { rates: null, currency: 'cny', exchangeRate: 7.2 },
  })
  on('fs.exists', () => ({ value: true }))
  on('fs.read', () => ({
    value: JSON.stringify({ models: { sonnet: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } } }),
  }))

  await clear($)
  await start($)
  await $.turn.start({ text: 'go', turnId: 't1' })
  await step($, 't1', 0, 'claude-sonnet-5-5')
  await clock.settle()

  // The file's $3 per million becomes ¥21.60, not ¥3.00.
  expect(await shown($, /¥21\.60/)).toBe('¥21.60')
})

test('a multiplier alone still converts the ledger under ¥', async ($, on) => {
  const { clock } = world(on, {
    usd: 0.5,
    entries: { rates: null, currency: 'cny', exchangeRate: 7.2 },
  })
  on('fs.exists', () => ({ value: true }))
  on('fs.read', () => ({ value: JSON.stringify({ multiplier: 2 }) }))

  await clear($)
  await start($)
  await $.turn.start({ text: 'go', turnId: 't1' })
  await step($, 't1', 0, 'claude-sonnet-5-5')
  await clock.settle()

  // $0.50 scaled by 2 is $1, shown at ¥7.20 — not ¥1.00.
  expect(await shown($, /¥7\.20/)).toBe('¥7.20')
})

test('a stream that throws does not leave the row waiting', async ($, on) => {
  const { clock } = world(on, { failStream: true })

  await clear($)
  await start($)
  await $.turn.start({ text: 'go', turnId: 't1' })

  let threw = false

  try {
    await step($, 't1', 0, 'claude-sonnet-5-5')
  } catch {
    threw = true
  }

  await clock.settle()

  expect(threw).toBe(true)
  // The waiting `…` is cleared even though no stop chunk ever arrived.
  expect(await shown($, /^…$/)).toBeUndefined()
  expect(await shown($, /^—$/)).toBe('—')
})

test('TTFT follows the latest request in a turn', async ($, on) => {
  const { clock } = world(on, { stepDelays: [500, 1500] })

  await clear($)
  await start($)
  await $.turn.start({ text: 'go', turnId: 't1' })
  await step($, 't1', 0, 'claude-sonnet-5-5')
  await step($, 't1', 1, 'claude-sonnet-5-5')
  await clock.settle()

  // The second request's wait, not the first one's.
  expect(await shown($, /1\.50s/)).toBe('1.50s')
  expect(await shown($, /0\.50s/)).toBeUndefined()
})

test('an entry from before savedAt is stamped so it can expire', async ($, on) => {
  const usage = {
    'claude-sonnet-5-5': {
      input_tokens: 5,
      output_tokens: 0,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    },
  }
  const { clock, log } = world(on, {
    entries: {
      'reading:deadbeef': { usage, cwd: '/proj', opener: 'a private first message' },
    },
  })

  await clear($)
  await start($)
  await clock.settle()

  const stamped = log.get('reading:deadbeef') as { savedAt?: unknown; usage?: unknown; opener?: unknown }

  expect(typeof stamped.savedAt).toBe('number')
  expect(stamped.usage).toEqual(usage)
  // The old entry's opener text is replaced by the digest.
  expect(typeof stamped.opener).toBe('string')
  expect((stamped.opener as string).startsWith('v2:')).toBe(true)
  expect(JSON.stringify(stamped)).not.toContain('private')
})

test('an entry untouched for a month is pruned', async ($, on) => {
  const { clock, log } = world(on, {
    entries: {
      'reading:deadbeef': {
        usage: {},
        savedAt: 0,
      },
    },
  })

  await clear($)
  await clock.advance(31 * 24 * 60 * 60_000)
  await start($)
  await clock.settle()

  expect(log.get('reading:deadbeef')).toBeUndefined()
})

test('a pricing.json in yuan converts to dollars when $ is chosen', async ($, on) => {
  const { clock } = world(on, { entries: { rates: null } })
  on('fs.exists', () => ({ value: true }))
  on('fs.read', () => ({
    value: JSON.stringify({
      currency: 'cny',
      models: { sonnet: { input: 7.2, output: 7.2, cacheRead: 7.2, cacheWrite: 7.2 } },
    }),
  }))

  await clear($)
  await start($)
  await $.turn.start({ text: 'go', turnId: 't1' })
  await step($, 't1', 0, 'claude-sonnet-5-5')
  await clock.settle()

  // 7.2 CNY per million at 7.2 CNY/USD is $1.00.
  expect(await shown($, /\$1\.00/)).toBe('$1.00')
})

test('the model button cycles among the models that answered', async ($, on) => {
  const { clock } = world(on)

  await clear($)
  await start($)
  await $.turn.start({ text: 'go', turnId: 't1' })
  await step($, 't1', 0, 'claude-opus-5-5')
  await step($, 't1', 1, 'claude-sonnet-5-5')
  await clock.settle()

  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  await ui.press({ key: 'more' })
  await ui.press({ key: 'model' })

  // The last response chose sonnet; one press moves to opus.
  expect((await ui.find({ type: 'Text', text: /· \/ 1M tokens/ }))?.text)
    .toBe('claude-opus-5-5 · / 1M tokens')
  await ui.unmount()
})