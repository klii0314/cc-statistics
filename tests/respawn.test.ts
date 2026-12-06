import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On, SessionUsage } from 'claude-code'

import { hashText } from '../hooks/keys'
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
      { role: 'user', text: 'hello', toolUses: [] },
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
