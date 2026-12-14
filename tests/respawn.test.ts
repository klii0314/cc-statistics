import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On, SessionUsage } from 'claude-code'

import { hashText, ownerDigest } from '../hooks/keys'
import { BAND } from './fixtures'

const USAGE = { startedAt: 0, context: {}, rateLimits: [], cost: { usd: 0 } } as unknown as SessionUsage

const RATES = {
  models: {
    sonnet: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  },
}

const MILLION = {
  input_tokens: 1_000_000,
  output_tokens: 0,
  cache_read_input_tokens: 0,
  cache_creation_input_tokens: 0,
}

async function shown($: Engine, text: RegExp): Promise<string | undefined> {
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  const found = await ui.find({ type: 'Text', text })

  await ui.unmount()

  return found?.text
}

// This file never starts a session: its one test is the first thing the hook
// module does, as a worker respawn that keeps the store would be.
test('a load that never saw session.start reads the stored counts back', async ($, on: On) => {
  const clock = mock.clock(on)
  const key = `reading:${hashText('/proj\nhello')}`
  const map = new Map<string, unknown>([
    ['rates', RATES],
    [key, { usage: { 'claude-sonnet-5-5': MILLION }, model: 'claude-sonnet-5-5', savedAt: 0 }],
  ])

  on('store.get', (_$, e) => ({ value: map.get(e.key) ?? null }))
  on('store.set', (_$, e) => {
    map.set(e.key, e.value)

    return { value: undefined }
  })
  on('store.delete', (_$, e) => {
    map.delete(e.key)

    return { value: undefined }
  })
  on('store.keys', () => ({ value: [...map.keys()] }))
  on('session.cwd', () => ({ value: '/proj' }))
  on('session.messages', () => ({
    value: [
      { role: 'user', text: 'hello', uuid: 'first-message', toolUses: [] },
      { role: 'assistant', text: 'ok', toolUses: [] },
    ],
  }))
  on('session.usage', () => ({ value: USAGE }))
  on('process.run', () => ({ value: { exitCode: 1, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))
  on('turn.step', async function* (_$, e) {
    yield { kind: 'text', index: 0, text: 'ok' }
    yield { kind: 'stop', stopReason: 'end_turn', usage: { model: e.model, ...MILLION } }

    return { turnId: e.turnId, index: e.index, answer: 'ok', toolUses: [], stopReason: 'end_turn', usage: null }
  })

  await $.turn.start({ text: 'go', turnId: 't1' })

  for await (const chunk of $.turn.step({ turnId: 't1', index: 0, model: 'claude-sonnet-5-5', messageCount: 1 })) {
    void chunk
  }

  await clock.settle()

  // The stored million was read back, and the write carries it on top of this
  // load's own million rather than replacing it. The shared settings are read
  // at session.start, which never came, so the costs stay on the ledger.
  expect(await shown($, /2\.00M/)).toBe('2.00M')
  expect(map.get(key)).toMatchObject({
    usage: { 'claude-sonnet-5-5': { ...MILLION, input_tokens: 2_000_000 } },
  })
})

test('a transcript that arrives after session.start still restores', async ($, on: On) => {
  const clock = mock.clock(on)
  const key = `reading:${hashText('/proj\nhello')}`
  const map = new Map<string, unknown>([
    [key, {
      usage: { 'claude-sonnet-5-5': MILLION },
      model: 'claude-sonnet-5-5',
      savedAt: 0,
      cwd: '/proj',
      opener: ownerDigest('hello'),
    }],
  ])
  // The start runs before the transcript exists; the opener arrives later.
  let messages: unknown[] = []

  on('store.get', (_$, e) => ({ value: map.get(e.key) ?? null }))
  on('store.set', (_$, e) => {
    map.set(e.key, e.value)

    return { value: undefined }
  })
  on('store.delete', (_$, e) => {
    map.delete(e.key)

    return { value: undefined }
  })
  on('store.keys', () => ({ value: [...map.keys()] }))
  on('session.cwd', () => ({ value: '/proj' }))
  on('session.messages', () => ({ value: messages as never }))
  on('session.usage', () => ({ value: USAGE }))
  on('process.run', () => ({ value: { exitCode: 1, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))
  on('turn.step', async function* (_$, e) {
    yield { kind: 'text', index: 0, text: 'ok' }
    yield { kind: 'stop', stopReason: 'end_turn', usage: { model: e.model, ...MILLION } }

    return { turnId: e.turnId, index: e.index, answer: 'ok', toolUses: [], stopReason: 'end_turn', usage: null }
  })

  await $.session.start({ cwd: '/proj', surface: 'desktop', isInteractive: true })

  messages = [
    { role: 'user', text: 'hello', uuid: 'first-message', toolUses: [] },
    { role: 'assistant', text: 'ok', toolUses: [] },
  ]

  await $.turn.start({ text: 'go', turnId: 't1' })

  for await (const chunk of $.turn.step({ turnId: 't1', index: 0, model: 'claude-sonnet-5-5', messageCount: 1 })) {
    void chunk
  }

  await clock.settle()

  // The stored million is read only once the transcript can name the
  // conversation, and the write carries it on top of this load's million.
  expect(map.get(key)).toMatchObject({
    usage: { 'claude-sonnet-5-5': { ...MILLION, input_tokens: 2_000_000 } },
  })
})

test('a load that never saw session.start applies the shared menu settings', async ($, on: On) => {
  const clock = mock.clock(on)
  const key = `reading:${hashText('/proj\nhello')}`
  const map = new Map<string, unknown>([
    ['settings', {
      version: 1,
      fields: null,
      rates: { models: { 'claude-sonnet-5-5': { input: 3 } }, currency: 'usd' },
      currency: 'cny',
      exchangeRate: 8,
    }],
    [key, {
      usage: { 'claude-sonnet-5-5': MILLION },
      model: 'claude-sonnet-5-5',
      savedAt: 0,
      cwd: '/proj',
      opener: ownerDigest('hello'),
    }],
  ])

  on('store.get', (_$, e) => ({ value: map.get(e.key) ?? null }))
  on('store.set', (_$, e) => {
    map.set(e.key, e.value)

    return { value: undefined }
  })
  on('store.delete', (_$, e) => {
    map.delete(e.key)

    return { value: undefined }
  })
  on('store.keys', () => ({ value: [...map.keys()] }))
  on('session.cwd', () => ({ value: '/proj' }))
  on('session.messages', () => ({
    value: [
      { role: 'user', text: 'hello', uuid: 'first-message', toolUses: [] },
      { role: 'assistant', text: 'ok', toolUses: [] },
    ],
  }))
  on('session.usage', () => ({ value: USAGE }))
  on('process.run', () => ({ value: { exitCode: 1, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))
  on('turn.step', async function* (_$, e) {
    yield { kind: 'text', index: 0, text: 'ok' }
    yield { kind: 'stop', stopReason: 'end_turn', usage: { model: e.model, ...MILLION } }

    return { turnId: e.turnId, index: e.index, answer: 'ok', toolUses: [], stopReason: 'end_turn', usage: null }
  })

  await $.turn.start({ text: 'go', turnId: 't1' })

  for await (const chunk of $.turn.step({ turnId: 't1', index: 0, model: 'claude-sonnet-5-5', messageCount: 1 })) {
    void chunk
  }

  await clock.settle()

  // Both millions at the shared $3/M, shown at 8 yuan to the dollar: ¥48.00.
  // Without the settings applied at turn.start, the ledger's $0.00 would show.
  expect(await shown($, /¥48\.00/)).toBe('¥48.00')
})

test('a /clear before the first answer still deletes the stored entry', async ($, on: On) => {
  const key = `reading:${hashText('/proj\nhello')}`
  const map = new Map<string, unknown>([
    [key, {
      usage: { 'claude-sonnet-5-5': MILLION },
      model: 'claude-sonnet-5-5',
      savedAt: 0,
      cwd: '/proj',
      opener: ownerDigest('hello'),
    }],
  ])
  const deletes: string[] = []
  // The engine empties the transcript before the hook's handler resumes.
  let cleared = false

  on('store.get', (_$, e) => ({ value: map.get(e.key) ?? null }))
  on('store.set', (_$, e) => {
    map.set(e.key, e.value)

    return { value: undefined }
  })
  on('store.delete', (_$, e) => {
    deletes.push(String(e.key))
    map.delete(e.key)

    return { value: undefined }
  })
  on('store.keys', () => ({ value: [...map.keys()] }))
  on('session.cwd', () => ({ value: '/proj' }))
  on('session.messages', () => ({
    value: cleared
      ? []
      : [
        { role: 'user', text: 'hello', uuid: 'first-message', toolUses: [] },
        { role: 'assistant', text: 'ok', toolUses: [] },
      ],
  }))
  on('session.usage', () => ({ value: USAGE }))
  on('process.run', () => ({ value: { exitCode: 1, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))
  on('session.end', (_$, e) => {
    cleared = true

    return { sessionId: e.sessionId }
  })

  await $.session.end({ reason: 'clear', sessionId: 's', resume: { id: 's' } })

  // The entry was named before the transcript went empty, so it is removed.
  expect(deletes).toContain(key)
  expect(map.has(key)).toBe(false)
})
