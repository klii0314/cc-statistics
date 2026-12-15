import type { EngineInterface } from 'claude-code'

import type { Tokens, UsageTable } from '../types'
import { canonicalText, hashText, ownerDigest, readOwner, sameOwner } from './keys'
import type { Owner } from './keys'
import { canonicalPath } from './paths'
import { safeModelId } from './pricing'
import { legacyTable, readTable } from './usage'

// ---- what outlives a session ---------------------------------------------
// A copied transcript may have a different session id. Prefer the UUID of
// its opening user message, falling back to the session id when the engine
// omits UUIDs. Both are digested. A separate key for each identity also
// keeps two new chats from racing to claim the same free numbered slot.
//
// The directory and opener still locate older entries for migration. Only
// one unambiguous legacy entry may be adopted by an answered conversation.
//
// Everything here belongs to one conversation per module load: a process that
// ran two conversations at once would have them share a slot.
let storeKey: string | null = null
let storeOwner: Owner | null = null

// Bumped whenever a conversation ends, so work still in flight for the one
// that ended can tell it has been overtaken: it neither writes its counts
// back nor claims a slot for a conversation that is gone.
let epoch = 0

// True while a /clear is draining and deleting. A write starting in that
// window belongs to the conversation being removed, so it is dropped.
let ending = false

// Writes queue behind one another. Two responses (or a subagent's turn and a
// main-loop step) can settle before the first write lands; without a queue
// the older snapshot could arrive last and replace the newer total.
let persistQueue: Promise<void> = Promise.resolve()

// A store call that never answers must not hold /clear forever. It still may
// land later; a write that lands after its conversation was cleared removes
// itself (see dropLateWrite).
const STORE_WAIT_MS = 1500

/** Waits at most `ms` for `work`; true when it settled, false on timeout. */
function atMost($: EngineInterface, work: Promise<unknown>, ms: number): Promise<boolean> {
  void work.catch(() => undefined)

  return new Promise(resolve => {
    let settled = false
    let timer: { cancel?: () => void } | undefined
    const finish = (done: boolean) => {
      if (settled) {
        return
      }

      settled = true
      timer?.cancel?.()
      resolve(done)
    }

    timer = $.clock.after(ms, () => finish(false)) as unknown as { cancel?: () => void }
    work.then(() => finish(true), () => finish(true))
  })
}

// A write that was already on its way when its conversation ended must not
// recreate the entry after /clear landed and deleted it. Only the write that
// still carries the timestamps and identity it made is removed.
async function dropLateWrite(
  $: EngineInterface,
  key: string,
  savedAt: number,
  identity: string | undefined,
): Promise<void> {
  try {
    const current: unknown = await $.store.get(key)

    if (current === null || typeof current !== 'object') {
      return
    }

    const record = current as Record<string, unknown>

    if (record.savedAt !== savedAt || (identity !== undefined && record.identity !== identity)) {
      return
    }

    await $.store.delete(key)
  } catch {
    // A cleanup that cannot run leaves the store as it is.
  }
}

// Older versions used the bare hash and numbered slots 2 through 32.
const LEGACY_SLOTS = 32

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
 * Old numbered slots may have gaps after a clear or expiry. A migrated
 * slot stays in place with its identity stamped on it. Scan the entire
 * bucket before adopting an unmarked entry, even for a read-only /clear.
 */
async function previousSlot(
  $: EngineInterface,
  base: string,
  owner: Owner & { identity: string },
  text: string,
  at: number,
): Promise<{ key: string; saved: object } | null> {
  const keys = new Set(await $.store.keys())
  let legacy: { key: string; saved: object } | null = null
  let ambiguous = false

  for (let slot = 1; slot <= LEGACY_SLOTS; slot += 1) {
    const key = slot === 1 ? base : `${base}:${slot}`

    if (!keys.has(key)) {
      continue
    }

    const saved = await $.store.get(key)

    if (epoch !== at) {
      return null
    }

    if (saved === null || typeof saved !== 'object') {
      continue
    }

    const stamped = readOwner(saved)

    if (stamped !== null && !sameOwner(stamped, owner.cwd, text, owner.opener)) {
      continue
    }

    if (stamped?.identity === owner.identity) {
      return { key, saved }
    }

    if (!('identity' in saved)) {
      ambiguous ||= legacy !== null
      legacy = { key, saved }
    }
  }

  return ambiguous ? null : legacy
}

async function findSlot($: EngineInterface, claim: boolean): Promise<Slot | null> {
  const at = epoch

  try {
    const messages = await $.session.messages()
    const opening = messages.find(message => message.role === 'user' && message.text.trim() !== '')

    if (opening === undefined) {
      return null
    }

    const cwd = await $.session.cwd()
    const uuid = opening.uuid?.trim()
    const id = uuid || (await $.session.id()).trim()

    if (!id || epoch !== at) {
      return null
    }

    const canonicalCwd = canonicalPath(cwd)
    const canonicalOpening = canonicalText(opening.text)
    const identity = `${uuid ? 'm' : 's'}:${ownerDigest(id)}`
    const owner = { cwd: canonicalCwd, opener: ownerDigest(canonicalOpening), identity }
    const rawBase = `reading:${hashText(`${cwd}\n${opening.text}`)}`
    const canonicalBase = `reading:${hashText(`${canonicalCwd}\n${canonicalOpening}`)}`
    // The canonical key first; the raw one keeps entries written before the
    // cwd and opener were normalized readable.
    const bases = canonicalBase === rawBase ? [canonicalBase] : [canonicalBase, rawBase]
    const keys = bases.map(base => `${base}:${identity}`)
    const blocked = new Set<string>()

    for (const key of keys) {
      const saved = await $.store.get(key)

      if (epoch !== at) {
        return null
      }

      if (saved === null || saved === undefined) {
        continue
      }

      const stamped = readOwner(saved)

      if (stamped === null || stamped.identity !== identity
        || !sameOwner(stamped, canonicalCwd, opening.text, owner.opener)) {
        blocked.add(key)
        continue
      }

      return claimSlot($, key, owner, saved, claim, at)
    }

    if (messages.some(message => message.role === 'assistant')) {
      for (const base of bases) {
        const previous = await previousSlot($, base, owner, opening.text, at)

        if (previous !== null) {
          return claimSlot($, previous.key, owner, previous.saved, claim, at)
        }
      }
    }

    if (!claim) {
      return null
    }

    // Claim the normalized key unless another conversation already owns it;
    // then try the raw key so this conversation still gets a slot of its own.
    const target = keys.find(key => !blocked.has(key))

    return target === undefined ? null : claimSlot($, target, owner, null, true, at)
  } catch {
    return null
  }
}

// Reserve a new slot before the first answer, or stamp a legacy entry
// without dropping its counts. A failed stamp still permits a read.
async function claimSlot(
  $: EngineInterface,
  key: string,
  owner: Owner,
  saved: unknown,
  claim: boolean,
  at: number,
): Promise<Slot | null> {
  if (claim) {
    try {
      const savedAt = await $.clock.now()

      if (epoch !== at) {
        return null
      }

      const record = saved !== null && typeof saved === 'object' ? saved : {}
      await $.store.set(key, { ...record, ...owner, savedAt })

      if (epoch !== at) {
        await dropLateWrite($, key, savedAt, owner.identity)
      }
    } catch {
      // Retry on the next write.
    }
  }

  return epoch === at
    ? { key, owner, taken: saved !== null && saved !== undefined }
    : null
}

async function accumulatorKey($: EngineInterface): Promise<string | null> {
  if (storeKey !== null) {
    return storeKey
  }

  const at = epoch
  const found = await findSlot($, true)

  if (found === null || epoch !== at) {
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
  const isCount = (value: unknown): value is number =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0

  if (!isCount(token.input) || !isCount(token.cached) || !isCount(token.output)) {
    return null
  }

  return { input: token.input, cached: token.cached, output: token.output }
}

/**
 * The counts stored for this conversation: null when the conversation is
 * named but nothing is stored, and undefined when it cannot be named yet (or
 * the conversation changed underneath). Rejects when the store cannot be
 * read, so the caller can ask again rather than take an unread total for an
 * empty one.
 */
export async function storedEntry($: EngineInterface): Promise<Entry | null | undefined> {
  const at = epoch
  const key = await accumulatorKey($)

  if (key === null) {
    // The transcript does not name the conversation yet. This is not an empty
    // entry: a later call may find the entry and must still read it back.
    return undefined
  }

  if (epoch !== at) {
    return undefined
  }

  const saved: unknown = await $.store.get(key)

  if (epoch !== at) {
    return undefined
  }

  if (saved === null || typeof saved !== 'object') {
    return null
  }

  const record = saved as { usage?: unknown; tokens?: unknown; model?: unknown }
  const savedModel = typeof record.model === 'string' ? safeModelId(record.model) : null
  const model = savedModel === 'unknown' ? null : savedModel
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
export function persistEntry(
  $: EngineInterface,
  snapshot: () => Promise<Entry | null>,
): Promise<void> {
  if (ending) {
    // The conversation is being cleared; its counts must not come back.
    return Promise.resolve()
  }

  const at = epoch
  const next = persistQueue.then(async () => {
    try {
      const entry = await snapshot()

      // A snapshot that could not be taken leaves the stored total alone.
      if (entry === null || epoch !== at) {
        return
      }

      const key = await accumulatorKey($)

      if (key === null || epoch !== at) {
        return
      }

      const savedAt = await $.clock.now()
      const owner = storeOwner

      if (epoch !== at) {
        return
      }

      await $.store.set(key, {
        ...entry,
        savedAt,
        // The owner the slot was claimed with, so the next load can tell this
        // conversation from a colliding one.
        ...(owner ?? {}),
      })

      if (epoch !== at) {
        await dropLateWrite($, key, savedAt, owner?.identity)
      }
    } catch {
      // A refused write costs the next restart, never the row on screen.
    }
  })

  persistQueue = next

  return next
}

/**
 * The entry this conversation's counts live under, without claiming a slot.
 * A /clear must ask for it before the engine empties the transcript: after
 * that, the conversation can no longer be named.
 */
export async function storedKey($: EngineInterface): Promise<string | null> {
  if (storeKey !== null) {
    return storeKey
  }

  const found = await findSlot($, false)

  return found !== null && found.taken ? found.key : null
}

/**
 * A /clear starts over for good: the stored entry goes with it. A resume keeps
 * the store, and the session that takes over reads it back. Either way the
 * next conversation names its own entry. `key` is the entry resolved before
 * the transcript was emptied; null means there is none to delete.
 */
export async function endConversation(
  $: EngineInterface,
  reason: 'clear' | 'resume',
  key: string | null = null,
): Promise<void> {
  if (reason === 'clear') {
    // Stop new writes, let every write already queued land, then move the
    // conversation on and delete. The epoch bump comes after the drain: a
    // write enqueued during it captured the old epoch and is dropped by its
    // own check, while a write started after the bump is stopped by `ending`
    // until the delete has landed.
    ending = true

    try {
      // A store that never answers must not hold /clear forever. Once the
      // wait is abandoned the epoch still moves on, and a write that was hung
      // finishes by noticing the epoch change and removing what it wrote.
      if (!(await atMost($, persistQueue, STORE_WAIT_MS))) {
        persistQueue = Promise.resolve()
      }

      epoch += 1

      // Delete both the pre-clear key and any slot an in-flight write claimed
      // before the drain settled, so a new chat's late write cannot survive.
      const targets = new Set<string>()

      if (key !== null) {
        targets.add(key)
      }

      if (storeKey !== null) {
        targets.add(storeKey)
      }

      for (const target of targets) {
        try {
          await atMost($, $.store.delete(target), STORE_WAIT_MS)
        } catch {
          // Nothing stored, or a store that refuses: the row still clears.
        }
      }
    } finally {
      ending = false
      storeKey = null
      storeOwner = null
    }

    return
  }

  // A resume keeps the store; the next conversation names its own entry.
  epoch += 1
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

    const keys = await $.store.keys()
    lastPruneAt = now

    for (const key of keys) {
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

        if (latest !== null && latest !== undefined
          && (typeof latestAt !== 'number' || now - latestAt > ENTRY_TTL_MS)) {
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
