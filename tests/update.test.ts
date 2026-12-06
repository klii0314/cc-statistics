import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { HttpResponse, On, SessionUsage } from 'claude-code'

import { BAND, macrotask } from './fixtures'

const ID = 'cc-statistics@cc-statistics'
const MANIFEST = 'https://raw.githubusercontent.com/klii0314/cc-statistics/HEAD/.claude-plugin/plugin.json'

// The ledger figures the mocks answer with; only `cost` is read by the plugin.
const USAGE = { startedAt: 0, context: {}, rateLimits: [], cost: { usd: 0 } } as unknown as SessionUsage

function answered(exitCode: number, stdout: string) {
  return {
    value: {
      exitCode,
      stdout,
      stderr: '',
      isStdoutTruncated: false,
      isStderrTruncated: false,
    },
  }
}

type WorldOptions = {
  /** What `claude plugin list --json` prints, by how many times it has been asked. */
  list: (call: number) => Promise<string> | string
  /** Runs when the band's button asks the CLI for the update. */
  updated?: () => void
}

// The world beneath the update check: a held clock, a CLI that answers
// `plugin list` and `plugin update`, a plugins directory whose
// known_marketplaces.json names the GitHub repository, and a manifest at its
// tip that says 0.13.0.
function world(on: On, options: WorldOptions) {
  const clock = mock.clock(on)
  const runs: string[][] = []
  const fetched: string[] = []
  const toasts: unknown[] = []
  let calls = 0

  on('store.get', () => ({ value: null }))
  on('store.set', () => ({ value: undefined }))
  on('store.delete', () => ({ value: undefined }))
  on('store.keys', () => ({ value: [] }))
  on('session.cwd', () => ({ value: '/proj' }))
  on('session.messages', () => ({ value: [{ role: 'user', text: 'hello', toolUses: [] }] }))
  on('session.usage', () => ({ value: USAGE }))
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  on('session.end', (_$, e) => ({ sessionId: e.sessionId }))
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))
  on('ui.toast', (_$, e) => {
    toasts.push(e)

    return { value: undefined }
  })
  on('process.run', async (_$, e) => {
    const argv = e.argv as string[]

    runs.push(argv)

    if (argv[2] === 'list') {
      calls += 1

      return answered(0, await options.list(calls))
    }

    options.updated?.()

    return answered(0, 'Updated cc-statistics to 0.12.0')
  })
  on('fs.exists', (_$, e) => ({ value: String(e.path).endsWith('known_marketplaces.json') }))
  on('fs.read', () => ({
    value: JSON.stringify({
      'cc-statistics': { source: { source: 'github', repo: 'klii0314/cc-statistics' } },
    }),
  }))
  on('http.fetch', (_$, e) => {
    fetched.push(e.url as string)

    // Only `ok` and `text` are read; the rest of the response is the engine's.
    const response = { ok: true, text: JSON.stringify({ version: '0.13.0' }) } as unknown as HttpResponse

    return { value: response }
  })

  return { clock, runs, fetched, toasts }
}

async function settle(clock: ReturnType<typeof mock.clock>): Promise<void> {
  await clock.settle()
  await macrotask()
  await clock.settle()
}

async function start($: Engine, clock: ReturnType<typeof mock.clock>): Promise<void> {
  await $.session.start({ cwd: '/proj', surface: 'desktop', isInteractive: true })
  await settle(clock)
}

// The band as it stands, and the label of its update button when it has one.
async function drawn($: Engine) {
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  const button = await ui.find({ type: 'Button', key: 'update' }) as { props?: { label?: string } } | undefined

  return { ui, label: button?.props?.label }
}

// Each test starts its clock further on, so the check's fifteen-minute
// throttle never carries over from the test before it.
const DAY = 24 * 60 * 60_000

test('a newer version in the folder offers the button, which updates by id', async ($, on) => {
  let installed = '0.11.0'
  const { clock, runs, toasts } = world(on, {
    list: () => JSON.stringify([{ id: ID, version: installed, folderVersion: '0.12.0' }]),
    updated: () => {
      installed = '0.12.0'
    },
  })

  await clock.advance(40 * DAY)
  await start($, clock)

  const { ui, label } = await drawn($)

  expect(label).toBe('update 0.12.0')

  await ui.press({ key: 'update' })
  await settle(clock)
  await ui.redraw()

  // The id names the marketplace the check found the plugin under.
  expect(runs.map(argv => argv.join(' '))).toContain(`claude plugin update ${ID}`)
  expect(JSON.stringify(toasts)).toContain('run /reload-plugins')
  // The check behind the button now sees the folder and the installed copy level.
  expect(await ui.find({ type: 'Button', key: 'update' })).toBeUndefined()
  await ui.unmount()
})

test('a marketplace install reads the repository\'s manifest at its tip', async ($, on) => {
  const { clock, fetched } = world(on, {
    list: () => JSON.stringify([{ id: ID, version: '0.11.0' }]),
  })

  await clock.advance(80 * DAY)
  await start($, clock)

  const { ui, label } = await drawn($)

  // No folder to compare with, so the marketplace's repository is asked.
  expect(fetched).toEqual([MANIFEST])
  expect(label).toBe('update 0.13.0')
  await ui.unmount()
})

test('a check that never answers keeps the last answer and leaves the next one free', async ($, on) => {
  let release: () => void = () => undefined
  const gate = new Promise<void>(resolve => {
    release = resolve
  })
  const { clock } = world(on, {
    list: async (call) => {
      if (call === 1) {
        await gate
      }

      return JSON.stringify([{ id: ID, version: '0.11.0', folderVersion: '0.12.0' }])
    },
  })

  await clock.advance(120 * DAY)
  await start($, clock)

  // Twenty seconds without an answer is not "no newer version": the row keeps
  // what it had, and the check must not stay busy for good.
  await clock.advance(21_000)
  await settle(clock)

  const first = await drawn($)

  expect(first.label).toBeUndefined()
  await first.ui.unmount()

  await clock.advance(16 * 60_000)
  await $.turn.start({ text: 'go', turnId: 't1' })
  await settle(clock)

  const second = await drawn($)

  expect(second.label).toBe('update 0.12.0')
  await second.ui.unmount()
  release()
})

test('a version that cannot be read is not an update', async ($, on) => {
  const { clock, fetched } = world(on, {
    list: () => JSON.stringify([{ id: ID, version: '0.11.0', folderVersion: 'dev' }]),
  })

  await clock.advance(160 * DAY)
  await start($, clock)

  const { ui, label } = await drawn($)

  // A tag like `dev` must not put an update button on the band.
  expect(label).toBeUndefined()
  expect(fetched).toEqual([])
  await ui.unmount()
})
