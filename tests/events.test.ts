import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On, SessionUsage } from 'claude-code'

import { hashText, ownerDigest } from '../hooks/keys'
import { EMPTY, READING_SHAPE, withRateDraft } from '../hooks/reading'
import { BAND, macrotask } from './fixtures'

// The ledger figures the mocks answer with; only `cost` is read by the plugin.
const USAGE = { startedAt: 0, context: {}, rateLimits: [], cost: { usd: 0 } } as unknown as SessionUsage

// The rates every test prices at: opus input 5, sonnet input 3 per million.
const RATES = {
  models: {
    opus: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
    sonnet: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  },
}

const MILLION = {
  input_tokens: 1_000_000,
  output_tokens: 0,
  cache_read_input_tokens: 0,
  cache_creation_input_tokens: 0,
}

const sessionKey = (base: string) => `${base}:s:${ownerDigest('session-one')}`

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

  // The real engine answers undefined, not null, for a key it has not stored.
  on('store.get', (_$, e) => ({ value: map.get(e.key) }))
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

  return {
    sets,
    deletes,
    get: (key: string) => map.get(key),
    put: (key: string, value: unknown) => {
      map.set(key, value)
    },
  }
}

type WorldOptions = {
  opener?: string
  uuid?: string
  sessionId?: string
  cwd?: string
  entries?: Record<string, unknown>
  outputTokens?: number
  /** What the engine's ledger reports, in US dollars. */
  usd?: number | (() => number)
  failLedger?: boolean
  /** Have the model's own stream throw instead of answering. */
  failStream?: boolean
  /** Milliseconds to wait before each step's first token, by step index. */
  stepDelays?: number[]
  /** Report the stop chunk's usage without a model id. */
  omitModel?: boolean
}

// The world beneath the plugin: a held clock, an in-memory store holding the
// shared rates, a conversation whose transcript grows as it answers, and a
// step that answers a million input tokens on whichever model the request
// names.
function world(on: On, options: WorldOptions = {}) {
  const clock = mock.clock(on)
  const log = memoryStore(on, { rates: RATES, ...options.entries })
  const toasts: unknown[] = []

  let opener = options.opener ?? 'hello'
  let uuid = options.uuid
  let sessionId = options.sessionId ?? 'session-one'
  let cwd = options.cwd ?? '/proj'
  let answered = false
  const output = options.outputTokens ?? 0

  on('session.cwd', () => ({ value: cwd }))
  if (options.failLedger) {
    on('ui.log', () => ({ value: undefined }))
  }
  on('session.id', () => ({ value: sessionId }))
  on('session.messages', () => ({
    value: answered
      ? [{ role: 'user', text: opener, uuid, toolUses: [] }, { role: 'assistant', text: 'ok', toolUses: [] }]
      : [{ role: 'user', text: opener, uuid, toolUses: [] }],
  }))
  on('session.usage', () => {
    if (options.failLedger) {
      throw new Error('ledger unavailable')
    }

    const usd = typeof options.usd === 'function' ? options.usd() : (options.usd ?? 0)

    return { value: { ...USAGE, cost: { usd } } }
  })
  on('process.run', () => ({ value: { exitCode: 1, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))
  on('ui.toast', (_$, e) => {
    toasts.push(e)

    return { value: undefined }
  })
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  on('session.end', (_$, e) => {
    // A /clear leaves an empty transcript behind; a resume keeps the copy.
    if (e.reason === 'clear') {
      answered = false
    }

    return { sessionId: e.sessionId }
  })
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_$, e) => ({ text: e.answer }))
  on('turn.step', async function* (_$, e) {
    if (options.failStream === true) {
      await clock.advance(100)
      throw new Error('the stream broke')
    }

    const delay = options.stepDelays?.[e.index] ?? 0

    if (delay > 0) {
      await clock.advance(delay)
    }

    const usage = counts(e.model, 1_000_000, output)

    yield { kind: 'text', index: 0, text: 'ok' }
    yield {
      kind: 'stop',
      stopReason: 'end_turn',
      usage: options.omitModel
        ? ({ ...usage, model: undefined } as unknown as typeof usage)
        : usage,
    }
    answered = true

    return { turnId: e.turnId, index: e.index, answer: 'ok', toolUses: [], stopReason: 'end_turn', usage: null }
  })

  return {
    clock,
    log,
    toasts,
    setOpener: (text: string) => {
      opener = text
    },
    setCwd: (text: string) => {
      cwd = text
    },
    switchChat: (id: string, message: string | undefined, resumed: boolean) => {
      sessionId = id
      uuid = message
      answered = resumed
    },
    // The conversation comes back with its transcript, as a restart's or a
    // resume's does: it has already answered.
    restart: () => {
      answered = true
    },
  }
}

// What the band draws after the events ran: the row reads the live atom.
async function shown($: Engine, text: RegExp): Promise<string | undefined> {
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  const found = await ui.find({ type: 'Text', text })

  await ui.unmount()

  return found?.text
}

// The band with its menu open, for the tests that press and type in it.
async function openMenu($: Engine) {
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })

  await ui.press({ key: 'more' })

  return ui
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

// What the shared settings hold now, as the store has them.
function settingsOf(log: { get: (key: string) => unknown }) {
  return (log.get('settings') ?? {}) as {
    fields?: Record<string, boolean> | null
    rates?: { currency?: string; models?: Record<string, Record<string, number>> } | null
    currency?: string | null
    exchangeRate?: number | null
  }
}

type SettingsPatch = {
  fields?: Record<string, boolean> | null
  rates?: { currency?: string; models?: Record<string, Record<string, number>> } | null
  currency?: string | null
  exchangeRate?: number | null
}

// Another session's save: the per-setting keys the plugin reads, plus the
// readable mirror older builds wrote.
function putSettings(
  log: { get: (key: string) => unknown; put: (key: string, value: unknown) => void },
  patch: SettingsPatch,
): void {
  const settings = { version: 1, ...settingsOf(log), ...patch }
  log.put('settings', settings)

  for (const name of ['fields', 'rates', 'currency', 'exchangeRate'] as const) {
    if (Object.prototype.hasOwnProperty.call(patch, name)) {
      log.put(`settings:${name}`, { value: settings[name] })
    }
  }
}

test('the four keys an older build wrote become one record', async ($, on) => {
  const fields = { ttft: false, tps: true, tokens: true, cache: true, turn: true, session: true }
  const { clock, log } = world(on, {
    entries: { fields, rates: RATES, currency: 'cny', exchangeRate: 8 },
  })

  await clear($)
  await start($)
  await clock.settle()

  // The first read folds them into the mirror and drops the old keys; each
  // setting moves to its own key when it is next saved. The rates are stamped
  // with the unit they are read in now.
  expect(log.get('settings')).toEqual({
    version: 1,
    fields,
    rates: { ...RATES, currency: 'cny' },
    currency: 'cny',
    exchangeRate: 8,
  })
  expect(log.get('fields')).toBeUndefined()
  expect(log.get('rates')).toBeUndefined()
  expect(log.get('currency')).toBeUndefined()
  expect(log.get('exchangeRate')).toBeUndefined()
})

test('a failed ledger read still counts and saves a completed response', async ($, on) => {
  const { clock, log } = world(on, { entries: { rates: null }, failLedger: true })

  await clear($)
  await start($)
  await $.turn.start({ text: 'go', turnId: 't1' })
  await step($, 't1', 0, 'claude-sonnet-5-5')
  await clock.settle()

  expect(await shown($, /1\.00M/)).toBe('1.00M')
  expect(log.get(sessionKey(`reading:${hashText('/proj\nhello')}`))).toMatchObject({
    usage: { 'claude-sonnet-5-5': MILLION },
  })
  expect(await shown($, /^\$/)).toBeUndefined()
})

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

test('a /clear before the first answer claims no slot', async ($, on) => {
  const { log } = world(on)

  // The chat holds only its opener and has nothing stored: /clear has nothing
  // to delete, and must not stamp an entry for a chat that never answered.
  await clear($)

  expect(log.sets.filter(key => key.startsWith('reading:'))).toEqual([])
  expect(log.deletes.filter(key => key.startsWith('reading:'))).toEqual([])
})

test('a new chat with the same opener starts at zero beside the old one', async ($, on) => {
  const base = `reading:${hashText('/proj\nhello')}`
  const older = {
    usage: { 'claude-sonnet-5-5': { ...MILLION, input_tokens: 50_000_000 } },
    model: 'claude-sonnet-5-5',
    savedAt: 0,
    cwd: '/proj',
    opener: ownerDigest('hello'),
  }
  const { clock, log } = world(on, { entries: { [base]: older } })

  await clear($)
  await start($)

  // The chat holds only its opener: whatever an earlier chat with the same
  // first message left under this hash is none of its business.
  expect(await shown($, /^—$/)).toBe('—')

  await $.turn.start({ text: 'go', turnId: 't1' })
  await step($, 't1', 0, 'claude-sonnet-5-5')
  await clock.settle()

  // Its own million, not the older chat's fifty.
  expect(await shown($, /1\.00M/)).toBe('1.00M')
  expect(await shown($, /\$3\.00/)).toBe('$3.00')
  expect(log.sets).toContain(sessionKey(base))
  expect(log.get(base)).toMatchObject({ usage: older.usage })
})

test('the first turn after clear reserves its own slot before the answer arrives', async ($, on) => {
  const base = `reading:${hashText('/proj\nhello')}`
  const { clock, log, setOpener } = world(on, { opener: 'old chat' })

  await start($)
  await clear($)
  const older = { cwd: '/proj', opener: ownerDigest('hello'), usage: { opus: MILLION } }
  log.put(base, older)
  setOpener('hello')
  await $.turn.start({ text: 'go', turnId: 't1' })
  expect(log.get(sessionKey(base))).toMatchObject({ opener: ownerDigest('hello') })
  await step($, 't1', 0, 'claude-sonnet-5-5')
  await clock.settle()
  expect(log.get(base)).toEqual(older)
  expect(log.get(sessionKey(base))).toMatchObject({ usage: { 'claude-sonnet-5-5': MILLION } })
})

test('identical transcripts resume by opening UUID even when session IDs change', async ($, on) => {
  const { clock, log, switchChat } = world(on, { uuid: 'opening-A' })
  await clear($)
  await start($)
  await $.turn.start({ text: 'hello', turnId: 'a' })
  await step($, 'a', 0, 'claude-sonnet-5-5')
  await clock.settle()
  const first = log.sets.find(key => key.startsWith('reading:'))!
  const change = async (id: string, uuid: string, resumed: boolean) => {
    await $.session.end({ reason: 'resume', sessionId: 'old', resume: { id } })
    switchChat(id, uuid, resumed)
    await $.turn.start({ text: 'hello', turnId: id })
  }

  await change('b', 'opening-B', false)
  await step($, 'b', 0, 'claude-opus-5-5')
  await step($, 'b', 1, 'claude-opus-5-5')
  await clock.settle()
  const second = log.sets.filter(key => key.startsWith('reading:')).pop()!
  expect(second).not.toBe(first)
  await change('b-copy', 'opening-B', true)
  expect(await shown($, /2\.00M/)).toBe('2.00M')
  expect(await shown($, /\$10\.00/)).toBe('$10.00')
  await change('a-copy', 'opening-A', true)
  expect(await shown($, /1\.00M/)).toBe('1.00M')
  expect(await shown($, /\$3\.00/)).toBe('$3.00')
  await change('b-again', 'opening-B', true)
  await clear($)
  expect(log.get(second)).toBeUndefined()
  expect(log.get(first)).toMatchObject({ usage: { 'claude-sonnet-5-5': MILLION } })
  expect(JSON.stringify([first, log.get(first)])).not.toContain('opening-A')
})

test('without message UUIDs distinct session IDs isolate identical openers', async ($, on) => {
  const { clock, switchChat } = world(on)
  await clear($)
  await start($)
  await $.turn.start({ text: 'hello', turnId: 'a' })
  await step($, 'a', 0, 'claude-sonnet-5-5')
  await clock.settle()
  await $.session.end({ reason: 'resume', sessionId: 'session-one', resume: { id: 'two' } })
  switchChat('two', undefined, true)
  await $.turn.start({ text: 'hello', turnId: 'b' })
  expect(await shown($, /1\.00M/)).toBeUndefined()
  await step($, 'b', 0, 'claude-opus-5-5')
  await clock.settle()
  await $.session.end({ reason: 'resume', sessionId: 'two', resume: { id: 'session-one' } })
  switchChat('session-one', undefined, true)
  await $.turn.start({ text: 'hello', turnId: 'a2' })
  expect(await shown($, /\$3\.00/)).toBe('$3.00')
})

test('ambiguous old entries survive resume, new writes and clear untouched', async ($, on) => {
  const base = `reading:${hashText('/proj\nhello')}`
  const other = `${base}:3`
  const old = { usage: { opus: MILLION }, cwd: '/proj', opener: ownerDigest('hello'), savedAt: 0 }
  const next = { ...old, usage: { sonnet: MILLION } }
  const { clock, log, restart } = world(on, { uuid: 'opening-A', entries: { [base]: old, [other]: next } })
  await clear($)
  restart()
  // A clear before the new worker has claimed a key must not pick an old
  // entry based on list order either.
  await clear($)
  expect(log.get(base)).toEqual(old)
  expect(log.get(other)).toEqual(next)
  restart()
  await start($)
  expect(await shown($, /1\.00M/)).toBeUndefined()
  await $.turn.start({ text: 'hello', turnId: 'a' })
  await step($, 'a', 0, 'claude-sonnet-5-5')
  await clock.settle()
  expect(await shown($, /1\.00M/)).toBe('1.00M')
  await clear($)
  expect(log.get(base)).toEqual(old)
  expect(log.get(other)).toEqual(next)
})

test('a migrated entry stays bound to its original opening message', async ($, on) => {
  const base = `reading:${hashText('/proj\nhello')}`
  const previous = { cwd: '/proj', opener: ownerDigest('hello'), usage: { opus: MILLION }, savedAt: 0 }
  const { log, restart, switchChat } = world(on, { uuid: 'opening-A', entries: { [base]: previous } })
  await clear($)
  restart()
  await start($)
  expect(await shown($, /1\.00M/)).toBe('1.00M')
  const migrated = log.get(base)
  expect(migrated).toMatchObject({ identity: `m:${ownerDigest('opening-A')}` })

  await $.session.end({ reason: 'resume', sessionId: 'old', resume: { id: 'b' } })
  switchChat('b', 'opening-B', true)
  await $.turn.start({ text: 'hello', turnId: 'b' })
  expect(await shown($, /1\.00M/)).toBeUndefined()
  await clear($)
  expect(log.get(base)).toEqual(migrated)

  switchChat('a-copy', 'opening-A', true)
  await $.turn.start({ text: 'hello', turnId: 'a-copy' })
  expect(await shown($, /1\.00M/)).toBe('1.00M')
  await clear($)
  expect(log.get(base)).toBeUndefined()
})

test('a resumed chat finds its saved counts after an earlier slot was deleted', async ($, on) => {
  const base = `reading:${hashText('/proj\nhello')}`
  const { log, restart } = world(on, {
    entries: {
      [`${base}:2`]: {
        usage: { 'claude-sonnet-5-5': MILLION }, model: 'claude-sonnet-5-5',
        cwd: '/proj', opener: ownerDigest('hello'), savedAt: 0,
      },
    },
  })

  await clear($)
  restart()
  await start($)
  expect(await shown($, /1\.00M/)).toBe('1.00M')
  expect(log.get(base)).toBeUndefined()
  await clear($)
  expect(log.get(`${base}:2`)).toBeUndefined()
})

test('a restored total is added once and priced at its own model\'s rates', async ($, on) => {
  const key = `reading:${hashText('/proj\nhello')}`
  const { clock, setOpener, restart } = world(on, {
    opener: 'sentinel',
    entries: { [key]: { usage: { 'claude-sonnet-5-5': MILLION }, model: 'claude-sonnet-5-5', savedAt: 0 } },
  })

  // The clear resets under the sentinel opener, leaving the seeded entry; the
  // conversation this test is about then comes back with its transcript.
  await clear($)
  restart()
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

  // The session taking over names the same conversation, its transcript still
  // holding the answer: its first turn reads the stored counts back.
  await $.turn.start({ text: 'go', turnId: 't2' })
  await clock.settle()

  expect(await shown($, /\$3\.00/)).toBe('$3.00')
})

test('a same-hash entry owned by another conversation keeps its own slot', async ($, on) => {
  const base = `reading:${hashText('/proj\nhello')}`
  const foreign = {
    usage: { 'claude-sonnet-5-5': MILLION },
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
  expect(log.sets).toContain(sessionKey(base))
  // The neighbour is not adopted; the prune may only rewrite its opener to a
  // digest and stamp it, never its counts.
  expect(log.get(base)).toMatchObject({
    usage: foreign.usage,
    model: foreign.model,
  })

  // /clear removes this conversation's slot, not the neighbour's.
  await clear($)
  expect(log.deletes).toContain(sessionKey(base))
  expect(log.deletes).not.toContain(base)
})

test('an entry stamped with its conversation reads back with its counts intact', async ($, on) => {
  const key = `reading:${hashText('/proj\nhello')}`
  const { clock, log, setOpener, restart } = world(on, {
    opener: 'sentinel',
    entries: {
      [key]: { usage: { 'claude-sonnet-5-5': MILLION }, model: 'claude-sonnet-5-5', savedAt: 0, cwd: '/proj', opener: 'hello' },
    },
  })

  await clear($)
  restart()
  setOpener('hello')
  await start($)

  // The owner matches, so the same slot is used and its counts restore; the
  // claim's stamp must not overwrite them, and it migrates the opener itself
  // to a digest so the text is not kept.
  expect(await shown($, /\$3\.00/)).toBe('$3.00')
  expect(log.get(key)).toMatchObject({ usage: { 'claude-sonnet-5-5': MILLION }, cwd: '/proj' })
  expect((log.get(key) as { opener?: string }).opener?.startsWith('v2:')).toBe(true)
  expect(JSON.stringify(log.get(key))).not.toContain('hello')

  await $.turn.start({ text: 'go', turnId: 't1' })
  await step($, 't1', 0, 'claude-sonnet-5-5')
  await clock.settle()

  expect(await shown($, /\$6\.00/)).toBe('$6.00')
  expect(log.sets).not.toContain(`${key}:2`)
})

test('a response whose model id cannot be a table key counts under unknown', async ($, on) => {
  const { clock } = world(on, { usd: 0.5, entries: { rates: null } })

  await clear($)
  await start($)
  await $.turn.start({ text: 'go', turnId: 't1' })
  await step($, 't1', 0, '__proto__')
  await clock.settle()

  // The id must not become a row key or reach the prototype, but the tokens
  // it reported are real and still count.
  expect(await shown($, /1\.00M/)).toBe('1.00M')
  expect(await shown($, /\$0\.50/)).toBe('$0.50')
})

test('a response with no model id still counts its tokens under unknown', async ($, on) => {
  const { clock } = world(on, { usd: 0.5, omitModel: true, entries: { rates: null } })

  await clear($)
  await start($)
  await $.turn.start({ text: 'go', turnId: 't1' })
  await step($, 't1', 0, 'claude-sonnet-5-5')
  await clock.settle()

  expect(await shown($, /1\.00M/)).toBe('1.00M')
  expect(await shown($, /\$0\.50/)).toBe('$0.50')
})

test('a resumed conversation finds its total when Windows path casing changes', async ($, on) => {
  const { clock, log, setCwd } = world(on, {
    cwd: 'C:\\Work',
    usd: 0.5,
    entries: { rates: null },
  })

  await clear($)
  await start($)
  await $.turn.start({ text: 'go', turnId: 't1' })
  await step($, 't1', 0, 'claude-sonnet-5-5')
  await clock.settle()

  expect(await shown($, /1\.00M/)).toBe('1.00M')

  // The same directory, spelled with another case and separator. A resume
  // must find the entry written above, not start a second one at zero.
  await $.session.end({ reason: 'resume', sessionId: 's', resume: { id: 's' } })
  setCwd('c:/work')
  await start($)

  expect(await shown($, /1\.00M/)).toBe('1.00M')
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

test('a reply handed over in one burst is rated over the whole request', async ($, on) => {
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
    // The request takes two seconds, then a non-streaming fallback or a
    // buffering proxy hands the whole reply over: text and stop 5 ms apart.
    await clock.advance(2000)
    yield { kind: 'text', index: 0, text: 'ok' }
    await clock.advance(5)
    yield { kind: 'stop', stopReason: 'end_turn', usage: counts(e.model, 100, 1000) }

    return { turnId: e.turnId, index: e.index, answer: 'ok', toolUses: [], stopReason: 'end_turn', usage: null }
  })

  await clear($)
  await start($)
  await $.turn.start({ text: 'go', turnId: 't1' })
  await step($, 't1', 0, 'claude-sonnet-5-5')

  // 1000 tokens over the 2.005s request, not over the 5ms burst: 499, not the
  // 200,000 the stream window would have said.
  expect(await shown($, /499 token\/s/)).toBe('499 token/s')
})

test('a burst does not spike the live estimate', async ($, on) => {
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
    // The reply only starts arriving after two seconds, then its chunks
    // trickle over 600 ms — far too short for the 800 tokens they carry.
    await clock.advance(2000)

    for (let i = 0; i < 31; i += 1) {
      yield { kind: 'text', index: 0, text: 'x'.repeat(100) }
    }

    await clock.advance(600)
    yield { kind: 'text', index: 0, text: 'x'.repeat(100) }
    await clock.advance(5)
    yield { kind: 'stop', stopReason: 'end_turn', usage: counts(e.model, 100, 1000) }

    return { turnId: e.turnId, index: e.index, answer: 'ok', toolUses: [], stopReason: 'end_turn', usage: null }
  })

  await clear($)
  await start($)
  await $.turn.start({ text: 'go', turnId: 't1' })

  const stream = $.turn.step({ turnId: 't1', index: 0, model: 'claude-sonnet-5-5', messageCount: 1 })

  // The 32nd chunk refreshes the estimate: 800 tokens over the whole 2.6s
  // request rather than over its 600ms trickle, which would read as ~1,300.
  for (let i = 0; i < 32; i += 1) {
    await stream.next()
  }

  expect(await shown($, /308 token\/s/)).toBe('308 token/s')

  for (let i = 0; i < 2; i += 1) {
    await stream.next()
  }

  // The stop's counted tokens over the whole request: 1000 / 2.605s.
  expect(await shown($, /384 token\/s/)).toBe('384 token/s')
})

test('a slow ledger read does not hold the stop chunk', async ($, on) => {
  const clock = mock.clock(on)
  memoryStore(on)
  let hold = false
  let reached: () => void = () => undefined
  let release: () => void = () => undefined
  const waiting = new Promise<void>(resolve => {
    reached = resolve
  })
  const gate = new Promise<void>(resolve => {
    release = resolve
  })

  on('session.cwd', () => ({ value: '/proj' }))
  on('session.messages', () => ({ value: [{ role: 'user', text: 'hello', toolUses: [] }] }))
  on('session.usage', async () => {
    if (hold) {
      reached()
      await gate
    }

    return { value: { ...USAGE, cost: { usd: 0.5 } } }
  })
  on('process.run', () => ({ value: { exitCode: 1, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  on('session.end', (_$, e) => ({ sessionId: e.sessionId }))
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))
  on('turn.step', async function* (_$, e) {
    await clock.advance(500)
    yield { kind: 'text', index: 0, text: 'ok' }
    await clock.advance(1000)
    yield { kind: 'stop', stopReason: 'end_turn', usage: counts(e.model, 100, 500) }

    return { turnId: e.turnId, index: e.index, answer: 'ok', toolUses: [], stopReason: 'end_turn', usage: null }
  })

  await clear($)
  await start($)
  await $.turn.start({ text: 'go', turnId: 't1' })
  hold = true

  const stream = $.turn.step({ turnId: 't1', index: 0, model: 'claude-sonnet-5-5', messageCount: 1 })
  await stream.next()
  const stop = stream.next()
  const delivered = await Promise.race([
    stop,
    waiting.then(() => macrotask()).then(() => null),
  ])

  // The stop chunk reaches the consumer while the ledger read is still held.
  const chunk = delivered !== null && !delivered.done ? delivered.value : null
  expect(chunk !== null && 'kind' in chunk ? chunk.kind : null).toBe('stop')
  release()
  await stream.next()
  await clock.settle()

  expect(await shown($, /500 token\/s/)).toBe('500 token/s')
  expect(await shown($, /\$0\.50/)).toBe('$0.50')
})

test('turn.complete refreshes the ledger costs and stops the waiting row', async ($, on) => {
  let usd = 0.5
  const { clock } = world(on, { usd: () => usd, entries: { rates: null } })

  await clear($)
  await start($)
  await $.turn.start({ text: 'go', turnId: 't1' })

  usd = 0.8
  await $.turn.complete({ turnId: 't1', answer: 'ok', durationMs: 100, isAborted: false, reason: 'answer' })
  await clock.settle()

  expect(await shown($, /\$0\.80/)).toBe('$0.80')
  expect(await shown($, /\$0\.30/)).toBe('$0.30')
  expect(await shown($, /^…$/)).toBeUndefined()
})

test('a subagent completion adds its usage and prices it at its model rates', async ($, on) => {
  const { clock, log } = world(on)

  await clear($)
  await start($)
  await $.turn.start({ text: 'go', turnId: 't1' })
  await step($, 't1', 0, 'claude-sonnet-5-5')
  await clock.settle()

  expect(await shown($, /\$3\.00/)).toBe('$3.00')

  await $.turn.complete({
    turnId: 't1',
    answer: 'ok',
    durationMs: 100,
    isAborted: false,
    reason: 'answer',
    agentId: 'agent-1',
    usage: {
      model: 'claude-opus-5-5',
      input_tokens: 1_000_000,
      output_tokens: 0,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    },
  })
  await clock.settle()

  // 1M opus input at $5 plus the main loop's 1M sonnet input at $3.
  expect(await shown($, /\$8\.00/)).toBe('$8.00')
  expect(await shown($, /2\.00M/)).toBe('2.00M')

  const base = `reading:${hashText('/proj\nhello')}`
  expect(log.get(sessionKey(base))).toMatchObject({
    usage: {
      'claude-sonnet-5-5': { input_tokens: 1_000_000 },
      'claude-opus-5-5': { input_tokens: 1_000_000 },
    },
    model: 'claude-sonnet-5-5',
  })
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

  // The session's cost is scaled from the first reading, before any response
  // has finished: $0.50 * 2 * 7.2, not $0.50 * 7.2.
  expect(await shown($, /¥7\.20/)).toBe('¥7.20')

  await $.turn.start({ text: 'go', turnId: 't1' })

  // Starting a turn keeps the scaled figure instead of putting the raw ledger
  // back until the stop chunk arrives.
  expect(await shown($, /¥7\.20/)).toBe('¥7.20')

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

test('a new step waits instead of showing the previous request', async ($, on) => {
  const clock = mock.clock(on)
  memoryStore(on)

  on('session.cwd', () => ({ value: '/proj' }))
  on('session.messages', () => ({ value: [{ role: 'user', text: 'hello', toolUses: [] }] }))
  on('session.usage', () => ({ value: { ...USAGE, cost: { usd: 0.5 } } }))
  on('process.run', () => ({ value: { exitCode: 1, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  on('session.end', (_$, e) => ({ sessionId: e.sessionId }))
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))

  let release: () => void = () => undefined
  const gate = new Promise<void>(resolve => {
    release = resolve
  })

  on('turn.step', async function* (_$, e) {
    // The second request of the turn takes its time before the first token.
    if (e.index > 0) {
      await gate
    }

    yield { kind: 'text', index: 0, text: 'ok' }
    yield { kind: 'stop', stopReason: 'end_turn', usage: counts(e.model, 100, 50) }

    return { turnId: e.turnId, index: e.index, answer: 'ok', toolUses: [], stopReason: 'end_turn', usage: null }
  })

  await clear($)
  await start($)
  await $.turn.start({ text: 'go', turnId: 't1' })
  await step($, 't1', 0, 'claude-sonnet-5-5')
  await clock.settle()

  // The first request has measured readings, so nothing is waiting.
  expect(await shown($, /^…$/)).toBeUndefined()

  const second = (async () => {
    for await (const chunk of $.turn.step({ turnId: 't1', index: 1, model: 'claude-sonnet-5-5', messageCount: 2 })) {
      void chunk
    }
  })()

  await clock.settle()

  // The second request has started but has no token yet: the row waits rather
  // than showing the first request's figures.
  expect(await shown($, /^…$/)).toBe('…')

  release()
  await second
  await clock.settle()

  expect(await shown($, /^…$/)).toBeUndefined()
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
  // Pruning runs once a day per load: a day on from the last one.
  await clock.advance(25 * 60 * 60_000)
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

// ---- the menu ---------------------------------------------------------------

test('a rate typed in the menu saves that field alone and reprices at once', async ($, on) => {
  const { clock, log } = world(on)

  await clear($)
  await start($)
  await $.turn.start({ text: 'go', turnId: 't1' })
  await step($, 't1', 0, 'claude-sonnet-5-5')
  await clock.settle()

  expect(await shown($, /\$3\.00/)).toBe('$3.00')

  const ui = await openMenu($)
  await ui.input({ key: 'rate-input', text: '9' })
  await clock.settle()

  // Only `input` was typed for this model; the other three keep following
  // the `sonnet` row the model is part of.
  expect(settingsOf(log).rates?.currency).toBe('usd')
  expect(settingsOf(log).rates?.models?.['claude-sonnet-5-5']).toEqual({ input: 9 })
  expect((await ui.find({ type: 'Text', text: /\$9\.00/ }))?.text).toBe('$9.00')
  expect((await ui.find({ key: 'rate-output' }))?.text).toContain('15')
  await ui.unmount()
})

test('a rate that is not a number is refused', async ($, on) => {
  const { clock, log, toasts } = world(on)

  await clear($)
  await start($)
  await $.turn.start({ text: 'go', turnId: 't1' })
  await step($, 't1', 0, 'claude-sonnet-5-5')
  await clock.settle()

  const ui = await openMenu($)
  await ui.input({ key: 'rate-input', text: 'free' })
  await ui.input({ key: 'rate-output', text: '-1' })
  await clock.settle()

  expect(JSON.stringify(toasts)).toContain('non-negative number')
  expect(settingsOf(log).rates?.models?.['claude-sonnet-5-5']).toBeUndefined()
  expect((await ui.find({ type: 'Text', text: /\$3\.00/ }))?.text).toBe('$3.00')
  await ui.unmount()
})

test('a rate typed in the menu follows the currency switch', async ($, on) => {
  const { clock } = world(on)

  await clear($)
  await start($)
  await $.turn.start({ text: 'go', turnId: 't1' })
  await step($, 't1', 0, 'claude-sonnet-5-5')
  await clock.settle()

  const ui = await openMenu($)
  await ui.press({ key: 'cur-cny' })
  await clock.settle()

  // The row was typed under $: under ¥ it is 7.2 times the number, in the
  // field as well as in the cost.
  expect((await ui.find({ type: 'Text', text: /¥21\.60/ }))?.text).toBe('¥21.60')
  expect((await ui.find({ key: 'rate-input' }))?.text).toContain('21.6')

  await ui.press({ key: 'cur-usd' })
  await clock.settle()

  expect((await ui.find({ type: 'Text', text: /\$3\.00/ }))?.text).toBe('$3.00')
  await ui.unmount()
})

test('a rate typed under ¥ is saved in yuan and shows in dollars under $', async ($, on) => {
  const { clock, log } = world(on)

  await clear($)
  await start($)
  await $.turn.start({ text: 'go', turnId: 't1' })
  await step($, 't1', 0, 'claude-sonnet-5-5')
  await clock.settle()

  const ui = await openMenu($)
  await ui.press({ key: 'cur-cny' })
  await ui.input({ key: 'rate-input', text: '36' })
  await clock.settle()

  expect(settingsOf(log).rates?.currency).toBe('cny')
  expect(settingsOf(log).rates?.models?.['claude-sonnet-5-5']).toEqual({ input: 36 })
  expect((await ui.find({ type: 'Text', text: /¥36\.00/ }))?.text).toBe('¥36.00')

  // ¥36 per million is $5 at 7.2, not $36 shown under a dollar sign.
  await ui.press({ key: 'cur-usd' })
  await clock.settle()

  expect((await ui.find({ type: 'Text', text: /\$5\.00/ }))?.text).toBe('$5.00')
  expect((await ui.find({ key: 'rate-input' }))?.text).toContain('5')
  await ui.unmount()
})

test('each setting saved from the menu leaves the others as they were', async ($, on) => {
  const { clock, log } = world(on)

  await clear($)
  await start($)
  await $.turn.start({ text: 'go', turnId: 't1' })
  await step($, 't1', 0, 'claude-sonnet-5-5')
  await clock.settle()

  const ui = await openMenu($)
  await ui.press({ key: 'f-tps' })
  await ui.input({ key: 'rate-input', text: '9' })
  await ui.press({ key: 'cur-cny' })
  await ui.input({ key: 'fx', text: '8' })
  await clock.settle()

  const settings = settingsOf(log)

  expect(settings.fields?.tps).toBe(false)
  expect(settings.fields?.ttft).toBe(true)
  // Typed while $ was chosen, so the row is dollars whatever is shown now.
  expect(settings.rates?.currency).toBe('usd')
  expect(settings.rates?.models?.['claude-sonnet-5-5']).toEqual({ input: 9 })
  expect(settings.currency).toBe('cny')
  expect(settings.exchangeRate).toBe(8)
  // $9 per million at 8 yuan to the dollar.
  expect((await ui.find({ type: 'Text', text: /¥72\.00/ }))?.text).toBe('¥72.00')
  await ui.unmount()
})

test('a rate typed here keeps a rate another session just saved', async ($, on) => {
  const { clock, log } = world(on, { entries: { rates: null } })

  await clear($)
  await start($)
  await $.turn.start({ text: 'go', turnId: 't1' })
  await step($, 't1', 0, 'claude-sonnet-5-5')
  await clock.settle()

  // Another session saves a rate for a model this one has not seen.
  putSettings(log, {
    rates: { models: { 'claude-opus-5-5': { input: 5 } } },
  })

  const ui = await openMenu($)
  await ui.input({ key: 'rate-input', text: '9' })
  await clock.settle()

  // The write merges against the record as it is now, not as this session
  // last read it, so the other model's rate survives.
  const rates = settingsOf(log).rates
  expect(rates?.models?.['claude-opus-5-5']).toEqual({ input: 5 })
  expect(rates?.models?.['claude-sonnet-5-5']).toEqual({ input: 9 })
  await ui.unmount()
})

test('a rate typed after another session cleared the rates does not bring the old rows back', async ($, on) => {
  const { clock, log } = world(on)

  await clear($)
  await start($)
  await $.turn.start({ text: 'go', turnId: 't1' })
  await step($, 't1', 0, 'claude-sonnet-5-5')
  await clock.settle()

  // Another session resets the rates after this row read them.
  putSettings(log, { fields: null, rates: null, currency: null, exchangeRate: null })

  const ui = await openMenu($)
  await ui.input({ key: 'rate-input', text: '9' })
  await clock.settle()

  // Only the model just typed is in the record: the rows this session still
  // remembers were cleared on purpose.
  expect(Object.keys(settingsOf(log).rates?.models ?? {})).toEqual(['claude-sonnet-5-5'])
  await ui.unmount()
})

test('a rate typed while another session changed fx uses the shared fx', async ($, on) => {
  const { clock, log } = world(on, {
    entries: {
      rates: { models: { opus: { input: 3 } }, currency: 'usd' },
      currency: 'cny',
      exchangeRate: 7.2,
    },
  })

  await clear($)
  await start($)
  await $.turn.start({ text: 'go', turnId: 't1' })
  await step($, 't1', 0, 'claude-sonnet-5-5')
  await clock.settle()

  // Another session moves fx to 8 after this row read 7.2.
  putSettings(log, {
    fields: null,
    rates: { models: { opus: { input: 3 } }, currency: 'usd' },
    currency: 'cny',
    exchangeRate: 8,
  })

  const ui = await openMenu($)
  await ui.input({ key: 'rate-input', text: '24' })
  await clock.settle()

  // The shared $3 row is converted at the authoritative fx (8), not this
  // row's stale 7.2.
  expect(settingsOf(log).rates?.models?.opus).toEqual({ input: 24 })
  await ui.unmount()
})

test('reset rates drops what the menu saved and the ledger prices again', async ($, on) => {
  const { clock, log } = world(on, { usd: 0.5 })

  await clear($)
  await start($)
  await $.turn.start({ text: 'go', turnId: 't1' })
  await step($, 't1', 0, 'claude-sonnet-5-5')
  await clock.settle()

  const ui = await openMenu($)
  await ui.input({ key: 'rate-input', text: '9' })
  await clock.settle()

  expect((await ui.find({ type: 'Text', text: /\$9\.00/ }))?.text).toBe('$9.00')

  await ui.press({ key: 'reset-rates' })
  await clock.settle()
  await macrotask()
  await clock.settle()

  expect(settingsOf(log).rates).toBeNull()
  expect((await ui.find({ type: 'Text', text: /\$0\.50/ }))?.text).toBe('$0.50')
  await ui.unmount()
})

test('the fx field takes a positive number and refuses the rest', async ($, on) => {
  const { clock, log, toasts } = world(on, {
    usd: 0.5,
    entries: { rates: null, currency: 'cny', exchangeRate: 7.2 },
  })

  await clear($)
  await start($)
  await $.turn.start({ text: 'go', turnId: 't1' })
  await step($, 't1', 0, 'claude-sonnet-5-5')
  await clock.settle()

  expect(await shown($, /¥3\.60/)).toBe('¥3.60')

  const ui = await openMenu($)
  await ui.input({ key: 'fx', text: '0' })
  await clock.settle()

  expect(JSON.stringify(toasts)).toContain('positive number')
  // The refused value leaves the saved rate as it was.
  expect(settingsOf(log).exchangeRate).toBe(7.2)

  await ui.input({ key: 'fx', text: '8' })
  await clock.settle()

  // The ledger's $0.50 at 8 yuan to the dollar.
  expect(settingsOf(log).exchangeRate).toBe(8)
  expect((await ui.find({ type: 'Text', text: /¥4\.00/ }))?.text).toBe('¥4.00')
  await ui.unmount()
})

test('the reading switches are saved for the other sessions', async ($, on) => {
  const { clock, log } = world(on)

  await clear($)
  await start($)
  await $.turn.start({ text: 'go', turnId: 't1' })
  await step($, 't1', 0, 'claude-sonnet-5-5')
  await clock.settle()

  const ui = await openMenu($)
  await ui.press({ key: 'f-ttft' })
  await clock.settle()

  expect(settingsOf(log).fields?.ttft).toBe(false)
  expect(await ui.find({ type: 'Text', text: /TTFT/ })).toBeUndefined()
  await ui.unmount()
})

test('what another session saved reaches this one on the next tick', async ($, on) => {
  const { clock, log } = world(on, { usd: 0.5 })

  await clear($)
  await start($)
  await $.turn.start({ text: 'go', turnId: 't1' })
  await step($, 't1', 0, 'claude-sonnet-5-5')
  await clock.settle()

  expect(await shown($, /\$3\.00/)).toBe('$3.00')

  // Another session dropped its rates and chose yuan at 8. Nothing in this
  // session does anything: three seconds on, the timer's tick reads the
  // store once and reprices. The ledger's $0.50 at 8 yuan to the dollar.
  putSettings(log, { fields: null, rates: null, currency: 'cny', exchangeRate: 8 })
  await clock.advance(3000)
  await macrotask()
  await clock.settle()

  expect(await shown($, /¥4\.00/)).toBe('¥4.00')
})

// ---- /clear while the store is busy -----------------------------------------

// A store whose reads and writes can be held, so a test can land a /clear in
// the middle of one.
function gatedWorld(on: On, resumed: boolean) {
  const clock = mock.clock(on)
  const map = new Map<string, unknown>([['rates', RATES]])
  const deletes: string[] = []
  let shouldHold: (key: string, op: 'get' | 'set' | 'delete') => boolean = () => false
  let release: () => void = () => undefined
  let reached: () => void = () => undefined
  const waiting = new Promise<void>(resolve => {
    reached = resolve
  })

  const hold = (): Promise<void> => new Promise<void>(resolve => {
    release = resolve
    reached()
  })

  on('store.get', async (_$, e) => {
    if (shouldHold(e.key, 'get')) {
      await hold()
    }

    return { value: map.get(e.key) ?? null }
  })
  on('store.set', async (_$, e) => {
    if (shouldHold(e.key, 'set')) {
      await hold()
    }

    map.set(e.key, e.value)

    return { value: undefined }
  })
  on('store.delete', async (_$, e) => {
    if (shouldHold(e.key, 'delete')) {
      await hold()
    }

    map.delete(e.key)
    deletes.push(e.key)

    return { value: undefined }
  })
  on('store.keys', () => ({ value: [...map.keys()] }))
  on('session.cwd', () => ({ value: '/proj' }))
  on('session.id', () => ({ value: 'session-one' }))
  on('session.messages', () => ({
    value: resumed
      ? [{ role: 'user', text: 'hello', toolUses: [] }, { role: 'assistant', text: 'ok', toolUses: [] }]
      : [{ role: 'user', text: 'hello', toolUses: [] }],
  }))
  on('session.usage', () => ({ value: { ...USAGE, cost: { usd: 0 } } }))
  on('process.run', () => ({ value: { exitCode: 1, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  on('session.end', (_$, e) => ({ sessionId: e.sessionId }))
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))
  on('turn.step', async function* (_$, e) {
    yield { kind: 'text', index: 0, text: 'ok' }
    yield { kind: 'stop', stopReason: 'end_turn', usage: counts(e.model, 1_000_000, 0) }

    return { turnId: e.turnId, index: e.index, answer: 'ok', toolUses: [], stopReason: 'end_turn', usage: null }
  })

  return {
    clock,
    deletes,
    get: (key: string) => map.get(key),
    put: (key: string, value: unknown) => {
      map.set(key, value)
    },
    holdWhen: (test: (key: string, op: 'get' | 'set' | 'delete') => boolean) => {
      shouldHold = test
    },
    waiting,
    release: () => release(),
  }
}

test('a write already on its way when /clear lands does not come back', async ($, on) => {
  const base = `reading:${hashText('/proj\nhello')}`
  const store = gatedWorld(on, false)
  let writes = 0

  await clear($)
  await start($)
  await $.turn.start({ text: 'go', turnId: 't1' })

  // The first write under the conversation's key after this point is the
  // counts themselves; the claim was made when the session started.
  store.holdWhen((key, op) => op === 'set' && key.startsWith('reading:') && ++writes === 1)
  await step($, 't1', 0, 'claude-sonnet-5-5')
  await store.waiting

  const clearing = clear($)
  await Promise.resolve()
  await Promise.resolve()
  store.release()
  await clearing
  await store.clock.settle()

  // /clear waits for the write in flight, then deletes: the entry is gone.
  expect(store.get(sessionKey(base))).toBeUndefined()
  expect(store.deletes).toContain(sessionKey(base))
})

test('a late restore adds the stored counts but keeps the latest answering model', async ($, on) => {
  const base = `reading:${hashText('/proj\nhello')}`
  const store = gatedWorld(on, true)
  let gets = 0

  await clear($)
  store.put(base, { usage: { 'claude-opus-5-5': MILLION }, model: 'claude-opus-5-5', savedAt: 0 })
  store.holdWhen((key, op) => op === 'get' && key === base && ++gets === 2)
  const starting = start($)
  await store.waiting
  try {
    await step($, 't1', 0, 'claude-sonnet-5-5')
  } finally {
    store.release()
  }
  await starting
  await store.clock.settle()

  expect(await shown($, /2\.00M/)).toBe('2.00M')
  expect(store.get(base)).toMatchObject({
    usage: { 'claude-opus-5-5': MILLION, 'claude-sonnet-5-5': MILLION },
    model: 'claude-sonnet-5-5',
  })
})

test('a restore already on its way when /clear lands does not merge back', async ($, on) => {
  const base = `reading:${hashText('/proj\nhello')}`
  const store = gatedWorld(on, true)
  let gets = 0

  await clear($)
  store.put(base, { usage: { 'claude-sonnet-5-5': MILLION }, model: 'claude-sonnet-5-5', savedAt: 0 })

  // The second read under the conversation's key is the stored entry; the
  // first is the slot lookup that precedes the claim.
  store.holdWhen((key, op) => op === 'get' && key === base && ++gets === 2)
  const starting = start($)
  await store.waiting

  const clearing = clear($)
  await Promise.resolve()
  await Promise.resolve()
  store.release()
  await starting
  await clearing
  await store.clock.settle()

  // The counts the restore was carrying belong to the chat that ended.
  expect(await shown($, /^—$/)).toBe('—')
  expect(store.get(base)).toBeUndefined()
})

test('a slot claim still in flight when /clear lands does not recreate the entry', async ($, on) => {
  const base = `reading:${hashText('/proj\nhello')}`
  const store = gatedWorld(on, true)
  let sets = 0

  await clear($)
  store.put(base, { usage: { 'claude-sonnet-5-5': MILLION }, model: 'claude-sonnet-5-5', savedAt: 0 })

  // The first write under the conversation's key is the restore's slot claim.
  store.holdWhen((key, op) => op === 'set' && key.startsWith('reading:') && ++sets === 1)
  const starting = start($)
  await store.waiting

  const clearing = clear($)
  await macrotask()
  store.release()
  await clearing
  await starting
  await store.clock.settle()

  // The claim landed before the delete, so /clear is the last word.
  expect(store.get(base)).toBeUndefined()
  expect(store.deletes).toContain(base)
})

test('a store that never answers does not hold session.start', async ($, on) => {
  const store = gatedWorld(on, true)
  let held = false

  await clear($)
  store.holdWhen((key, op) => {
    if (!held && op === 'get' && key === 'settings:fields') {
      held = true

      return true
    }

    return false
  })
  const starting = start($)
  await store.waiting

  // The store stays held; the start still finishes once its wait expires.
  await store.clock.advance(2000)
  await macrotask()
  await store.clock.settle()
  await starting
  await store.clock.settle()

  expect(await shown($, /^—$/)).toBe('—')
  store.release()
  await store.clock.settle()
})

test('/clear does not hang on a store that never answers', async ($, on) => {
  const base = `reading:${hashText('/proj\nhello')}`
  const key = sessionKey(base)
  const store = gatedWorld(on, false)

  await clear($)
  await start($)
  await $.turn.start({ text: 'go', turnId: 't1' })
  await step($, 't1', 0, 'claude-sonnet-5-5')
  await store.clock.settle()

  store.holdWhen((candidate, op) => op === 'delete' && candidate === key)
  const clearing = clear($)
  await store.waiting

  // The delete never answers; /clear still finishes and clears the row.
  await store.clock.advance(2000)
  await macrotask()
  await store.clock.settle()
  await clearing
  await store.clock.settle()

  expect(await shown($, /^—$/)).toBe('—')
  store.release()
  await store.clock.settle()
})

test('a slot claim that lands after /clear timed out is removed', async ($, on) => {
  const base = `reading:${hashText('/proj\nhello')}`
  const store = gatedWorld(on, true)
  let sets = 0

  await clear($)
  store.put(base, { usage: { 'claude-sonnet-5-5': MILLION }, model: 'claude-sonnet-5-5', savedAt: 0 })

  store.holdWhen((key, op) => op === 'set' && key.startsWith('reading:') && ++sets === 1)
  const starting = start($)
  await store.waiting

  const clearing = clear($)
  await macrotask()
  await store.clock.advance(2000)
  await macrotask()
  await store.clock.settle()
  await clearing

  // The claim only lands after /clear gave up waiting; it removes itself.
  store.release()
  await store.clock.settle()
  await starting
  await store.clock.settle()

  expect(store.get(base)).toBeUndefined()
})

test('typing a draft for another model does not inherit the previous model\'s draft', async ($, on) => {
  // The UI driver submits inputs. Apply the same draft transition as onInput
  // without pressing Enter, then exercise the mounted model switch and redraw.
  let value = withRateDraft({
    ...EMPTY,
    isMenuOpen: true,
    model: 'claude-sonnet-5-5',
    rates: RATES,
    usage: { 'claude-opus-5-5': MILLION, 'claude-sonnet-5-5': MILLION },
    drafts: { fx: '7.' },
  }, 'input', '99')
  let version = 1
  on('state.get', () => ({ value: { value: { shape: READING_SHAPE, value }, version } }))
  on('state.set', (_$, e) => {
    value = (e as { value: { value: typeof value } }).value.value
    version += 1

    return { value: { isSet: true, version } }
  })
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect((await ui.find({ key: 'rate-input' }))?.text).toContain('99')

  await ui.press({ key: 'model' })
  expect(value.model).toBe('claude-opus-5-5')
  value = withRateDraft(value, 'output', '40')
  version += 1
  await ui.redraw()

  expect((await ui.find({ key: 'rate-output' }))?.text).toContain('40')
  expect(value.drafts.fx).toBe('7.')
  expect((await ui.find({ key: 'rate-input' }))?.text).toContain('5')
  expect((await ui.find({ key: 'rate-input' }))?.text).not.toContain('99')
  await ui.unmount()
})

test('a rate typed after another session moved fx reprices file rows at the shared fx', async ($, on) => {
  const { clock, log } = world(on, {
    outputTokens: 1_000_000,
    entries: {
      rates: null,
      currency: 'cny',
      exchangeRate: 7.2,
    },
  })
  on('fs.exists', () => ({ value: true }))
  on('fs.read', () => ({
    value: JSON.stringify({
      currency: 'usd',
      models: { sonnet: { input: 3, output: 10, cacheRead: 0.3, cacheWrite: 3.75 } },
    }),
  }))

  await clear($)
  await start($)
  await $.turn.start({ text: 'go', turnId: 't1' })
  await step($, 't1', 0, 'claude-sonnet-5-5')
  await clock.settle()

  // Another session moves fx from 7.2 to 8 before this session saves input.
  putSettings(log, {
    fields: null,
    rates: null,
    currency: 'cny',
    exchangeRate: 8,
  })

  const ui = await openMenu($)
  await ui.input({ key: 'rate-input', text: '20' })
  await clock.settle()
  await ui.redraw()

  // 1M input at typed ¥20 + 1M output at file's $10 * shared fx 8 = ¥100.00
  // (not $10 * stale 7.2 + 20 = ¥92.00).
  expect((await ui.find({ type: 'Text', text: /¥100\.00/ }))?.text).toBe('¥100.00')
  expect((await ui.find({ key: 'fx' }))?.text).toContain('8')
  await ui.unmount()
})

test('an in-flight settings sync tick does not revert a local menu edit', async ($, on) => {
  const store = gatedWorld(on, false)
  let held = false

  await clear($)
  await start($)
  await $.turn.start({ text: 'go', turnId: 't1' })
  await step($, 't1', 0, 'claude-sonnet-5-5')
  await store.clock.settle()

  // Hold the next settings read (from the 3s sync timer).
  store.holdWhen((key, op) => {
    if (op === 'get' && key === 'settings:fields' && !held) {
      held = true

      return true
    }

    return false
  })

  await store.clock.advance(3000)
  await macrotask()
  await store.waiting

  // While the sync tick is holding the old USD snapshot, the user switches to ¥.
  const ui = await openMenu($)
  await ui.press({ key: 'cur-cny' })
  store.release()
  await store.clock.settle()
  await macrotask()
  await store.clock.settle()
  await ui.redraw()

  // The local switch to ¥ must survive the stale sync tick.
  expect((await ui.find({ type: 'Text', text: /¥21\.60/ }))?.text).toBe('¥21.60')
  await ui.unmount()
})
