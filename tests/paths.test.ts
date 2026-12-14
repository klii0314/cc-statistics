import type { EngineInterface } from 'claude-code'
import { expect, test } from 'claude-code/testing'

import { canonicalPath, joinPath, pluginsDirectory, samePath, separatorOf } from '../hooks/paths'

function engine(root: string, files: string[]): EngineInterface {
  const known = new Set(files)

  return {
    plugin: { root },
    fs: {
      exists: async (path: string) => known.has(path),
    },
  } as unknown as EngineInterface
}

test('a Windows install copy climbs to the plugins directory', async () => {
  const root = 'C:\\Users\\me\\.claude\\plugins\\cache\\market\\cc-statistics\\1.0'
  const known = 'C:\\Users\\me\\.claude\\plugins\\known_marketplaces.json'

  expect(separatorOf(root)).toBe('\\')
  expect(joinPath('C:\\Users\\me\\', 'cc-statistics', 'pricing.json'))
    .toBe('C:\\Users\\me\\cc-statistics\\pricing.json')
  expect(await pluginsDirectory(engine(root, [known])))
    .toBe('C:\\Users\\me\\.claude\\plugins')
})

test('a POSIX install copy climbs to the plugins directory', async () => {
  const root = '/home/me/.claude/plugins/cache/market/cc-statistics/1.0'
  const known = '/home/me/.claude/plugins/known_marketplaces.json'

  expect(separatorOf(root)).toBe('/')
  expect(joinPath('/home/me/', 'cc-statistics', 'pricing.json'))
    .toBe('/home/me/cc-statistics/pricing.json')
  expect(await pluginsDirectory(engine(root, [known])))
    .toBe('/home/me/.claude/plugins')
})

test('a folder with no plugins directory around it names none', async () => {
  expect(await pluginsDirectory(engine('/repo/cc-statistics', []))).toBeNull()
  expect(await pluginsDirectory(engine('C:\\repo\\cc-statistics', []))).toBeNull()
})

test('pluginsDirectory handles trailing slashes and mixed separators', async () => {
  const trailing = 'C:\\Users\\me\\.claude\\plugins\\cache\\market\\cc-statistics\\1.0\\'
  const mixed = 'C:\\Users\\me\\.claude\\plugins/cache/market/cc-statistics/1.0/'
  const known = 'C:\\Users\\me\\.claude\\plugins\\known_marketplaces.json'

  expect(await pluginsDirectory(engine(trailing, [known])))
    .toBe('C:\\Users\\me\\.claude\\plugins')
  expect(await pluginsDirectory(engine(mixed, [known])))
    .toBe('C:\\Users\\me\\.claude\\plugins')
  expect(samePath('C:\\Users\\Me\\p\\', 'c:/users/me/p')).toBe(true)
  expect(samePath('/home/me/p/', '/home/me/p')).toBe(true)
})

test('a path is canonical for identity across case and separators', () => {
  expect(canonicalPath('C:\\Users\\Me\\P\\')).toBe('c:/users/me/p')
  expect(canonicalPath('c:/users/me/p/')).toBe('c:/users/me/p')
  expect(canonicalPath('/home/me/p/')).toBe('/home/me/p')
  expect(canonicalPath('/')).toBe('/')
})
