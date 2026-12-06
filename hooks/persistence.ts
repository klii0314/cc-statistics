import type { EngineInterface } from 'claude-code'

import type { Tokens, UsageTable } from '../types'
import { hashText, ownerDigest, readOwner, sameOwner } from './keys'
import type { Owner } from './keys'
import { legacyTable, readTable } from './usage'

// ---- what outlives a session ---------------------------------------------
// `$.state` belongs to the session, so a resumed or restarted session starts
// empty. The accumulator is mirrored into `$.store` under the conversation's
// working directory and the text of its first user message: a restart resumes
// under a new session id with a copied transcript, so the id changes while
// those do not. The directory keeps two projects' identical openers apart.
//
// The key is only a 32-bit hash of those two, and two conversations with the
// same opener share it outright, so the entry itself carries its owner: a
// slot whose owner names another conversation is skipped in favour of the
// next one (`reading:<hash>:2`, `:3`, …), and /clear removes only its own.
// A chat that has not answered yet is new whatever its opener, so it takes an
// empty slot and adopts nothing: otherwise every "hi" would inherit the last
// "hi"'s counts. The owner's opener is a digest, not the text: the store
// keeps only a hash of what a person typed as their first message.
//
// Everything here belongs to one conversation per module load: a process that
// ran two conversations at once would have them share a slot.
let storeKey: string | null = null
let storeOwner: Owner | null = null

// Bumped whenever a conversation ends, so work still in flight for the one
// that ended can tell it has been overtaken: it neither writes its counts
// back nor claims a slot for a conversation that is gone.
let epoch = 0

// Writes queue behind one another. Two responses (or a subagent's turn and a
// main-loop step) can settle before the first write lands; without a queue
// the older snapshot could arrive last and replace the newer total.
let persistQueue: Promise<void> = Promise.resolve()

// How many same-hash slots to try before doing without persistence: more
// colliding conversations than this is already far past a realistic accident.
const MAX_SLOTS = 32

// A conversation's entry is kept while it may still be resumed; one untouched
// for a month is dropped, so abandoned chats do not pile up forever.
const ENTRY_TTL_MS = 30 * 24 * 60 * 60_000

// Pruning walks every key, so it runs once a day per load rather than at
// every session start.
const PRUNE_EVERY_MS = 24 * 60 * 60_000

let lastPruneAt: number | null = null

/** What one conversation's entry in the store holds. */
export type Entry = {
  usage: UsageTable
  model: string | null
}

type Slot = {
  key: string
  owner: Owner
  /** Whether an entry is already stored under the key. */
  taken: boolean
}

/**
 * Which conversation this load is on: a /clear or a resume moves it on. Work
 * still in flight for the one that ended reads this before it touches the row
 * or the store, and stops when it has moved.
 */
export function generation(): number {
  return epoch
}

/**
 * The slot this conversation's counts live under, or null while the
 * transcript cannot name it yet. A conversation that has already answered is
 * recognised by its directory and opener; a chat that holds nothing but its
 * opener takes an empty slot. `claim` is false for a lookup that must not
 * write — a /clear finding the entry to delete.
 */
async function findSlot($: EngineInterface, claim: boolean): Promise<Slot | null> {
  const at = epoch

  try {
    const messages = await $.session.messages()
    const opening = messages.find(message => message.role === 'user' && message.text.trim() !== '')

    if (opening === undefined) {
      return null
    }

    const cwd = await $.session.cwd()
    const digest = ownerDigest(opening.text)
    const owner: Owner = { cwd, opener: digest }
    const base = `reading:${hashText(`${cwd}\n${opening.text}`)}`
    // A restart, a respawn and a resume copy the transcript, so an answer in
    // it means the conversation is already under way.
    const continued = messages.some(message => message.role === 'assistant')

    for (let slot = 0; slot < MAX_SLOTS; slot += 1) {
      const key = slot === 0 ? base : `${base}:${slot + 1}`
      const saved = await $.store.get(key)

      if (epoch !== at) {
        return null
      }

      if (continued) {
        const stamped = readOwner(saved)

        if (stamped !== null && !sameOwner(stamped, cwd, opening.text, digest)) {
          continue
        }
      } else if (saved !== null) {
        // Not an empty slot: a chat that has not answered yet takes none of
        // what an earlier one (or an unowned entry) left under this hash.
        continue
      }

      if (claim) {
        // Claim the slot at once: a parallel conversation with the same
        // opener must see the owner before this one has priced its first
        // response, or both would pick the same empty slot and overwrite
        // each other. An entry from before owners were kept has none: the
        // first conversation to ask adopts it (its counts are kept), and the
        // stamp names it now.
        try {
          const record = saved !== null && typeof saved === 'object' ? saved : {}

          await $.store.set(key, { ...record, ...owner, savedAt: await $.clock.now() })
        } catch {
          // A refused stamp still leaves the key usable for this load.
        }

        if (epoch !== at) {
          return null
        }
      }

      return { key, owner, taken: saved !== null }
    }

    return null
  } catch {
    return null
  }
}

async function accumulatorKey($: EngineInterface): Promise<string | null> {
  if (storeKey !== null) {
    return storeKey
  }

  const found = await findSlot($, true)

  if (found === null) {
    return null
  }

  storeKey = found.key
  storeOwner = found.owner

  return found.key
}

// An older save's three totals, before counts were kept per model.
function readLegacyTokens(raw: unknown): Tokens | null {
  if (raw === null || typeof raw !== 'object') {
    return null
  }

  const token = raw as { input?: unknown; cached?: unknown; output?: unknown }

  if (typeof token.input !== 'number'
    || typeof token.cached !== 'number'
    || typeof token.output !== 'number') {
    return null
  }

  return { input: token.input, cached: token.cached, output: token.output }
}

/**
 * The counts stored for this conversation, or null when nothing is stored
 * (or the transcript cannot name the conversation yet). Rejects when the
 * store cannot be read, so the caller can ask again rather than take an
 * unread total for an empty one.
 */
export async function storedEntry($: EngineInterface): Promise<Entry | null> {
  const at = epoch
  const key = await accumulatorKey($)

  if (key === null || epoch !== at) {
    return null
  }

  const saved: unknown = await $.store.get(key)

  if (epoch !== at || saved === null || typeof saved !== 'object') {
    return null
  }

  const record = saved as { usage?: unknown; tokens?: unknown; model?: unknown }
  const model = typeof record.model === 'string' ? record.model : null
  // The current save holds a row per model; an older one holds three totals.
  const current = readTable(record.usage)
  const legacy = readLegacyTokens(record.tokens)
  const usage = current !== null && Object.keys(current).length > 0
    ? current
    : legacy !== null
      ? legacyTable(legacy, model)
      : null

  return usage === null ? null : { usage, model }
}

/**
 * Queues a write of `snapshot` under the conversation's slot; the snapshot is
 * taken when the write's turn comes, and the promise resolves once the store
 * has answered. A write that belonged to a conversation that has since ended
 * is dropped, and a failure never breaks the queue.
 */
export function persistEntry($: EngineInterface, snapshot: () => Promise<Entry>): Promise<void> {
  const at = epoch
  const next = persistQueue.then(async () => {
    try {
      const entry = await snapshot()

      if (epoch !== at) {
        return
      }

      const key = await accumulatorKey($)

      if (key === null || epoch !== at) {
        return
      }

      const savedAt = await $.clock.now()

      if (epoch !== at) {
        return
      }

      await $.store.set(key, {
        ...entry,
        savedAt,
        // The owner the slot was claimed with, so the next load can tell this
        // conversation from a colliding one.
        ...(storeOwner ?? {}),
      })
    } catch {
      // A refused write costs the next restart, never the row on screen.
    }
  })

  persistQueue = next

  return next
}

/**
 * A /clear starts over for good: the stored entry goes with it. A resume keeps
 * the store, and the session that takes over reads it back. Either way the
 * next conversation names its own entry.
 */
export async function endConversation($: EngineInterface, reason: 'clear' | 'resume'): Promise<void> {
  // Everything still in flight for the conversation that ends stops here.
  epoch += 1

  if (reason === 'clear') {
    // A write already on its way to the store lands before the delete below,
    // so the delete is the last word and the entry cannot come back.
    await persistQueue

    // Only an entry that names this conversation goes: a slot it claimed, or
    // — when the conversation was never priced in this load — the one its
    // owner is stamped on. An empty slot is left alone, so /clear cannot
    // claim one for a chat that is on its way out.
    let key = storeKey

    if (key === null) {
      const found = await findSlot($, false)

      key = found !== null && found.taken ? found.key : null
    }

    if (key !== null) {
      try {
        await $.store.delete(key)
      } catch {
        // Nothing stored, or a store that refuses: the row still clears.
      }
    }
  }

  storeKey = null
  storeOwner = null
}

/** Drops entries no conversation has touched for a month. */
export async function pruneEntries($: EngineInterface): Promise<void> {
  try {
    const now = await $.clock.now()

    if (lastPruneAt !== null && now - lastPruneAt < PRUNE_EVERY_MS) {
      return
    }

    lastPruneAt = now

    for (const key of await $.store.keys()) {
      if (!key.startsWith('reading:')) {
        continue
      }

      const saved = await $.store.get(key)

      if (saved === null || typeof saved !== 'object') {
        continue
      }

      const record = saved as Record<string, unknown>
      const at = record.savedAt

      if (typeof at === 'number' && now - at > ENTRY_TTL_MS) {
        // Read once more: a conversation may have claimed (and re-stamped) the
        // entry while this walked the keys.
        const latest = await $.store.get(key)
        const latestAt = latest !== null && typeof latest === 'object'
          ? (latest as Record<string, unknown>).savedAt
          : undefined

        if (typeof latestAt !== 'number' || now - latestAt > ENTRY_TTL_MS) {
          await $.store.delete(key)
        }

        continue
      }

      const stamped = readOwner(saved)
      const needsTime = typeof at !== 'number'
      const needsDigest = stamped !== null && !stamped.opener.startsWith('v2:')

      if (!needsTime && !needsDigest) {
        continue
      }

      // Work from the entry as it is now, not as it was a moment ago, so a
      // claim's owner and timestamp are not overwritten by this older read.
      const latest = await $.store.get(key)

      if (latest === null || typeof latest !== 'object') {
        continue
      }

      const current = latest as Record<string, unknown>
      const currentOwner = readOwner(latest)
      let next: Record<string, unknown> | null = null

      if (typeof current.savedAt !== 'number') {
        // An entry saved before savedAt was kept cannot be aged; start its
        // clock now, so an abandoned one is not kept forever.
        next = { ...current, savedAt: now }
      }

      if (currentOwner !== null && !currentOwner.opener.startsWith('v2:')) {
        // An entry from before the digest was kept still holds the opener's
        // text; replace it with the digest now.
        next = { ...(next ?? current), opener: ownerDigest(currentOwner.opener) }
      }

      if (next !== null) {
        await $.store.set(key, next)
      }
    }
  } catch {
    // A store that cannot be walked keeps its entries; nothing on screen changes.
  }
}
