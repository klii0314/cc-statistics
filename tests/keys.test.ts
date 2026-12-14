import { expect, test } from 'claude-code/testing'

import { hashText, ownerDigest, readOwner, sameOwner } from '../hooks/keys'

test('the slot hash is stable and short', () => {
  expect(hashText('hello')).toBe(hashText('hello'))
  expect(hashText('a')).not.toBe(hashText('b'))
  expect(hashText('hello')).toMatch(/^[0-9a-f]+$/)
})

test('the owner digest hides the opener and still tells conversations apart', () => {
  const digest = ownerDigest('hello')

  expect(digest).toMatch(/^v2:/)
  expect(digest).not.toContain('hello')
  expect(ownerDigest('hello')).toBe(digest)
  expect(ownerDigest('other')).not.toBe(digest)
})

test('an entry from before the digest still matches its own conversation', () => {
  const digest = ownerDigest('hello')

  // The old entry holds the opener itself; only its own text matches it.
  expect(sameOwner({ cwd: '/p', opener: 'hello' }, '/p', 'hello', digest)).toBe(true)
  expect(sameOwner({ cwd: '/p', opener: digest }, '/p', 'hello', digest)).toBe(true)
  expect(sameOwner({ cwd: '/p', opener: 'other' }, '/p', 'hello', digest)).toBe(false)
  expect(sameOwner({ cwd: '/q', opener: digest }, '/p', 'hello', digest)).toBe(false)
})

test('a record without both owner strings is no owner at all', () => {
  expect(readOwner({ cwd: '/p', opener: 'x' })).toEqual({ cwd: '/p', opener: 'x' })
  expect(readOwner({ cwd: '/p' })).toBeNull()
  expect(readOwner(null)).toBeNull()
})

test('an owner matches a Windows path in any case or separator', () => {
  const digest = ownerDigest('hello')

  expect(sameOwner({ cwd: 'C:\\Work', opener: digest }, 'c:/work', 'hello', digest)).toBe(true)
  expect(sameOwner({ cwd: 'C:/Work/', opener: digest }, 'c:\\work', 'hello', digest)).toBe(true)
  expect(sameOwner({ cwd: 'C:\\Other', opener: digest }, 'c:/work', 'hello', digest)).toBe(false)
})

test('an opener matches across line endings while new keys use one form', () => {
  const digest = ownerDigest('a\nb')

  expect(sameOwner({ cwd: '/p', opener: digest }, '/p', 'a\r\nb', digest)).toBe(true)
  // An entry from before canonicalization holds the raw text's digest.
  expect(sameOwner({ cwd: '/p', opener: ownerDigest('a\r\nb') }, '/p', 'a\r\nb', digest)).toBe(true)
})
