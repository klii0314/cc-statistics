import { expect, test } from 'claude-code/testing'

import { isNewer, pluginJsonUrl, repoOf, versionParts } from '../hooks/versions'

test('versions compare by their parts', () => {
  expect(isNewer('0.5.6', '0.5.5')).toBe(true)
  expect(isNewer('0.5.5', '0.5.5')).toBe(false)
  expect(isNewer('0.5.10', '0.5.9')).toBe(true)
  expect(isNewer('1.0', '0.9.9')).toBe(true)
  expect(isNewer('v1.2.3', '1.2.3')).toBe(false)
  expect(isNewer('0.5.6-beta', '0.5.5')).toBe(true)
  expect(versionParts('not a version')).toBeNull()
  // A version the file cannot parse is not an update waiting to be taken.
  expect(isNewer('dev', '0.10.0')).toBe(false)
  expect(isNewer('0.10.1', 'not a version')).toBe(false)
})

test('a marketplace source names its GitHub repository', () => {
  expect(repoOf({ source: 'github', repo: 'klii0314/cc-statistics' })).toBe('klii0314/cc-statistics')
  expect(repoOf({ source: 'git', url: 'https://github.com/klii0314/cc-statistics.git' }))
    .toBe('klii0314/cc-statistics')
  expect(repoOf({ source: 'git', url: 'git@github.com:klii0314/cc-statistics.git' }))
    .toBe('klii0314/cc-statistics')
  expect(repoOf({ source: 'git', url: 'ssh://git@github.com/owner/repo.git' })).toBe('owner/repo')
  expect(repoOf({ source: 'git', url: 'https://notgithub.com/owner/repo' })).toBeNull()
  expect(repoOf({ source: 'git', url: 'https://example.org/github.com/owner/repo' })).toBeNull()
  expect(repoOf({ source: 'git', url: 'https://github.com/owner/repo/extra' })).toBeNull()
  expect(repoOf({ source: 'directory', path: 'C:/somewhere' })).toBeNull()
  expect(repoOf(null)).toBeNull()
})

test('a repository name that is not two plain segments names nothing', () => {
  // Whatever a marketplace file holds goes into a URL as it is, so the
  // segments are checked the same way whichever field they came from.
  expect(repoOf({ source: 'github', repo: 'owner/..' })).toBeNull()
  expect(repoOf({ source: 'github', repo: 'owner/repo/extra' })).toBeNull()
  expect(repoOf({ source: 'github', repo: 'owner/re po' })).toBeNull()
  expect(repoOf({ source: 'git', url: 'https://github.com/owner/../evil' })).toBeNull()
  expect(repoOf({ source: 'git', url: 'https://github.com/owner/repo?x=1' })).toBe('owner/repo')
})

test('the manifest URL points at the repository tip', () => {
  expect(pluginJsonUrl('klii0314/cc-statistics'))
    .toBe('https://raw.githubusercontent.com/klii0314/cc-statistics/HEAD/.claude-plugin/plugin.json')
})
