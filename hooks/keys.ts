/**
 * The opening text and message UUID (or session ID) are stored as digests.
 * Older entries lack identity and may still have the raw opening text.
 */
export type Owner = { cwd: string; opener: string; identity?: string }

export function readOwner(raw: unknown): Owner | null {
  if (raw === null || typeof raw !== 'object') {
    return null
  }

  const { cwd, opener, identity } = raw as Partial<Owner>

  if (typeof cwd !== 'string' || typeof opener !== 'string') {
    return null
  }

  return typeof identity === 'string' ? { cwd, opener, identity } : { cwd, opener }
}

/** FNV-1a over UTF-16 code units: a short, stable slot key. */
export function hashText(text: string): string {
  let hash = 2166136261

  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }

  return (hash >>> 0).toString(16)
}

// Two passes over the opener: the slot key's single 32-bit hash is enough to
// find a conversation, and this stricter pair tells colliding ones apart
// without writing the text itself to the store.
export function ownerDigest(text: string): string {
  return `v2:${hashText(text)}:${hashText(`\u0000${text}`)}`
}

export function sameOwner(stamped: Owner, cwd: string, text: string, digest: string): boolean {
  if (stamped.cwd !== cwd) {
    return false
  }

  if (stamped.opener === digest) {
    return true
  }

  // An entry from before the digest was kept holds the opener itself: match
  // it exactly, and the claim that follows rewrites it with the digest.
  return !stamped.opener.startsWith('v2:') && stamped.opener === text
}
