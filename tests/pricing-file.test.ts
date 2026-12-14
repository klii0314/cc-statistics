import type { EngineInterface } from 'claude-code'
import { expect, test } from 'claude-code/testing'

import { joinPath } from '../hooks/paths'
import { loadPricing } from '../hooks/pricing-file'

// The installed copy's shape: the versioned folder is what an update replaces.
const ROOT = '/plugins/cache/cc-statistics/cc-statistics/0.12.1'
const STABLE = '/plugins/cc-statistics/pricing.json'
const LEGACY = joinPath(ROOT, 'pricing.json')
const KNOWN = '/plugins/known_marketplaces.json'

// Every rate row the tests put in a file: only the keys matter here.
const ROW = { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 }

function file(models: Record<string, typeof ROW>): string {
  return JSON.stringify({ models })
}

// The little of the engine `loadPricing` touches: a root, a file map and a log.
function engine(files: Map<string, string>, logs: string[] = []): EngineInterface {
  return {
    plugin: { root: ROOT },
    fs: {
      exists: async (path: string) => files.has(path),
      read: async (path: string) => {
        const text = files.get(path)

        if (text === undefined) {
          throw new Error(`missing ${path}`)
        }

        return text
      },
    },
    ui: {
      log: (line: string) => {
        logs.push(line)
      },
    },
  } as unknown as EngineInterface
}

test('a pricing file beside the plugin cache wins over the install copy', async () => {
  const files = new Map([
    [KNOWN, ''],
    [STABLE, file({ stable: ROW })],
    [LEGACY, file({ legacy: ROW })],
  ])

  const pricing = await loadPricing(engine(files))

  // Both files are there; the durable one is read, not the versioned copy.
  expect(pricing?.models.stable).toEqual(ROW)
  expect(pricing?.models.legacy).toBeUndefined()
})

test('a dev folder with no plugin cache still reads its own pricing.json', async () => {
  const pricing = await loadPricing(engine(new Map([[LEGACY, file({ legacy: ROW })]])))

  expect(pricing?.models.legacy).toEqual(ROW)
})

test('an unknown currency warns once and still prices in dollars', async () => {
  const logs: string[] = []
  const valid = new Map([
    [KNOWN, ''],
    [STABLE, file({ stable: ROW })],
  ])

  // A valid file first clears any notice left by an earlier test.
  await loadPricing(engine(valid, logs))
  logs.length = 0

  const invalid = new Map([
    [KNOWN, ''],
    [STABLE, JSON.stringify({ currency: 'EUR', models: { stable: ROW } })],
  ])

  const first = await loadPricing(engine(invalid, logs))
  await loadPricing(engine(invalid, logs))

  expect(first?.currency).toBe('usd')
  expect(logs.length).toBe(1)
  expect(logs[0]).toContain('currency "EUR"')
})

test('the install copy still prices, with one hint to move it', async () => {
  const logs: string[] = []
  const both = new Map([
    [KNOWN, ''],
    [STABLE, file({ stable: ROW })],
    [LEGACY, file({ legacy: ROW })],
  ])

  // A stable read first clears any hint left by an earlier test.
  await loadPricing(engine(both, logs))
  logs.length = 0

  const onlyLegacy = new Map([
    [KNOWN, ''],
    [LEGACY, file({ legacy: ROW })],
  ])

  const first = await loadPricing(engine(onlyLegacy, logs))
  const second = await loadPricing(engine(onlyLegacy, logs))

  expect(first?.models.legacy).toEqual(ROW)
  expect(second?.models.legacy).toEqual(ROW)
  // The file keeps working, but the notice is written once, not every turn.
  expect(logs.length).toBe(1)
  expect(logs[0]).toContain('move it to')
})
