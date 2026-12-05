import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Fields, Reading, StoredPricing, Tokens } from '../types'
import { ALL_FIELDS, readFields, sameFields } from './fields'
import { hasRates, isModelKey, parsePricing, ratesFor, readRates, withRates } from './pricing'
import type { Pricing, Rates } from './pricing'
import { addUsage, estimateTokens, legacyTable, mergeTables, priceUsage, readTable, totalsOf } from './usage'
import { isNewer, pluginJsonUrl, repoOf } from './versions'

const ZERO_RATES: Rates = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }

const EMPTY: Reading = {
  ttftMs: null,
  tps: null,
  sessionUsd: null,
  turnUsd: null,
  isStreaming: false,
  usage: {},
  turnUsage: {},
  pricedBy: 'ledger',
  customUsd: 0,
  updateVersion: null,
  fields: ALL_FIELDS,
  isMenuOpen: false,
  rates: null,
  model: null,
  currency: 'usd',
  exchangeRate: 7.2,
  drafts: {},
}

// The band's one value: a write redraws the row the hook read it in.
const reading = atom(
  { plugin: 'cc-statistics', key: 'reading' } as const,
  EMPTY,
  { shape: 'reading-13' },
)

// How often the row refreshes while a response streams (in chunks, so no
// clock read rides along with every piece). The live estimate weights each
// character by the script it belongs to (usage.ts); the stop chunk's counted
// tokens replace it.
const LIVE_EVERY = 32

function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(ms < 10000 ? 2 : 1)}s`
}

function rate(tps: number): string {
  return tps >= 100 ? tps.toFixed(0) : tps.toFixed(1)
}

function money(amount: number, symbol: string): string {
  if (amount === 0) {
    return `${symbol}0.00`
  }

  return amount < 0.1 ? `${symbol}${amount.toFixed(4)}` : `${symbol}${amount.toFixed(2)}`
}

function count(n: number): string {
  if (n >= 1_000_000) {
    return `${(n / 1_000_000).toFixed(2)}M`
  }

  if (n >= 1_000) {
    return `${(n / 1_000).toFixed(2)}k`
  }

  return `${n}`
}

function percent(part: number, whole: number): string {
  return whole > 0 ? `${((part / whole) * 100).toFixed(2)}%` : '—'
}

function turnCost(sessionUsd: number | null, turnStartUsd: number | null): number | null {
  if (sessionUsd === null || turnStartUsd === null) {
    return null
  }

  return Math.max(0, sessionUsd - turnStartUsd)
}

// Who the row's costs are in: the ledger and `pricing.json` are US dollars,
// which the renderer converts with `fx` under `¥`; the menu's rates are typed
// in the chosen currency already and are shown as they are.
function fxOf(row: Reading): number {
  return row.currency === 'cny' ? row.exchangeRate : 1
}

// A row priced from the plugin's own rates: the figures are in the chosen
// currency, each model's tokens at its own row's rates.
function priceWith(row: Reading, pricing: Pricing): Reading {
  const sessionUsd = priceUsage(row.usage, pricing)

  return {
    ...row,
    pricedBy: 'custom' as const,
    customUsd: sessionUsd,
    sessionUsd,
    turnUsd: priceUsage(row.turnUsage, pricing),
  }
}

// The last complaint about pricing.json: the file is read again at every
// turn, so a broken one logs once until its error changes, and a load that
// succeeds (or finds no file) re-arms the warning.
let pricingWarning: string | null = null

function warnPricing($: EngineInterface, message: string): void {
  if (pricingWarning === message) {
    return
  }

  pricingWarning = message
  $.ui.log(message)
}

// The plugin's own rates, when the person wrote them beside it. Read again at
// every turn's start, so an edit lands on the next turn with no reload.
async function loadPricing($: EngineInterface): Promise<Pricing | null> {
  const path = `${$.plugin.root}/pricing.json`

  try {
    if (!(await $.fs.exists(path))) {
      pricingWarning = null

      return null
    }
  } catch {
    // No usable filesystem at all: the ledger prices, quietly as before.
    return null
  }

  let parsed: unknown

  try {
    parsed = JSON.parse(await $.fs.read(path))
  } catch (error) {
    // The file is there but unreadable or malformed. An absent file means
    // "no custom pricing"; a broken one is a mistake to surface, not to
    // silently price from the ledger through.
    warnPricing($, `cc-statistics: ${path} does not parse (${error instanceof Error ? error.message : String(error)}); falling back to the engine's ledger`)

    return null
  }

  const pricing = parsePricing(parsed)

  if (pricing === null) {
    warnPricing($, `cc-statistics: ${path} is not a pricing object; falling back to the engine's ledger`)

    return null
  }

  pricingWarning = null

  return pricing
}

// ---- the update button's check -------------------------------------------
// The CLI knows what is installed and, for the folder a folder-install reads,
// what version sits there: `folderVersion` newer than `version` is a version
// waiting to be taken. The check runs behind a draw, throttled, and never per
// piece of the stream.
const CHECK_EVERY_MS = 15 * 60_000
const CHECK_TIMEOUT_MS = 20_000
let lastCheckAt: number | null = null
let isChecking = false

// A check that never answers (a fetch or a CLI call stuck) must not leave
// `isChecking` set forever, which would stop every later check.
async function within<T>($: EngineInterface, work: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: { cancel: () => void } | undefined
  const timeout = new Promise<undefined>(resolve => {
    timer = $.clock.after(ms, () => resolve(undefined)) as unknown as { cancel: () => void }
  })
  try {
    return await Promise.race([work, timeout])
  } finally {
    timer?.cancel()
  }
}

// The directory holding known_marketplaces.json, found by climbing out of the
// installed copy (`.../.claude/plugins/cache/<market>/<plugin>/<version>`).
async function pluginsDirectory($: EngineInterface): Promise<string | null> {
  const sep = $.plugin.root.includes('\\') ? '\\' : '/'
  let dir = $.plugin.root

  for (let i = 0; i < 6; i += 1) {
    const cut = dir.lastIndexOf(sep)

    if (cut <= 0) {
      return null
    }

    dir = dir.slice(0, cut)

    if (await $.fs.exists(`${dir}${sep}known_marketplaces.json`)) {
      return dir
    }
  }

  return null
}

// A marketplace install keeps no copy of the folder the version would come
// from, so the repository recorded for its marketplace is asked directly.
async function remoteVersion(
  $: EngineInterface,
  marketplace: string,
  installed: string,
): Promise<string | null> {
  const dir = await pluginsDirectory($)

  if (dir === null) {
    return null
  }

  const sep = dir.includes('\\') ? '\\' : '/'
  const known: unknown = JSON.parse(await $.fs.read(`${dir}${sep}known_marketplaces.json`))

  if (known === null || typeof known !== 'object') {
    return null
  }

  const entry = (known as Record<string, unknown>)[marketplace]
  const source = entry !== null && typeof entry === 'object'
    ? (entry as { source?: unknown }).source
    : null
  const repo = repoOf(source)

  if (repo === null) {
    return null
  }

  const response = await $.http.fetch(pluginJsonUrl(repo))

  if (!response.ok) {
    return null
  }

  const remote: unknown = JSON.parse(response.text)

  if (remote === null || typeof remote !== 'object') {
    return null
  }

  const version = (remote as { version?: unknown }).version

  return typeof version === 'string' && isNewer(version, installed) ? version : null
}

async function newerVersion($: EngineInterface): Promise<string | null> {
  const result = await $.process.run(
    ['claude', 'plugin', 'list', '--json'],
    { timeoutMs: 30_000 },
  )

  if (result.exitCode !== 0) {
    return null
  }

  const rows: unknown = JSON.parse(result.stdout)

  if (!Array.isArray(rows)) {
    return null
  }

  const prefix = `${$.plugin.name}@`

  for (const raw of rows) {
    if (raw === null || typeof raw !== 'object') {
      continue
    }

    const row = raw as { id?: unknown; version?: unknown; folderVersion?: unknown }

    if (typeof row.id !== 'string' || !row.id.startsWith(prefix)) {
      continue
    }

    const installed = typeof row.version === 'string' ? row.version : null
    const onDisk = typeof row.folderVersion === 'string' ? row.folderVersion : null

    if (installed === null) {
      return null
    }

    if (onDisk !== null) {
      // An older folder is a downgrade, not an update waiting to be taken.
      return isNewer(onDisk, installed) ? onDisk : null
    }

    return await remoteVersion($, row.id.slice(prefix.length), installed)
  }

  return null
}

async function checkUpdate($: EngineInterface): Promise<void> {
  const now = await $.clock.now()

  if (isChecking || (lastCheckAt !== null && now - lastCheckAt < CHECK_EVERY_MS)) {
    return
  }

  isChecking = true
  lastCheckAt = now

  try {
    const latest = await within($, newerVersion($), CHECK_TIMEOUT_MS)

    // No answer in time is not "no newer version": keep the last answer.
    if (latest === undefined) {
      return
    }

    await update($, reading, row => (row.updateVersion === latest ? row : { ...row, updateVersion: latest }))
  } catch {
    // A check that cannot run leaves the last answer.
  } finally {
    isChecking = false
  }
}

// ---- what outlives a session ---------------------------------------------
// `$.state` belongs to the session, so a resumed or restarted session starts
// empty. The accumulator is mirrored into `$.store` under the session's id:
// a reload, a respawn and a resume keep the id and read it back, a new chat
// has a new id and starts at zero.
// The conversation, by its working directory and the text of its first user
// message: a restart resumes under a new session id with a copied transcript,
// so the id changes while those do not. The directory keeps two projects'
// identical openers apart. A brand-new chat has no message yet and no key.
//
// The key is only a 32-bit hash of those two, and two conversations with the
// same opener share it outright, so the entry itself carries its owner: a
// slot whose owner names another conversation is skipped in favour of the
// next one (`reading:<hash>:2`, `:3`, …), and /clear removes only its own.
// The owner's opener is a digest, not the text: the store never keeps what a
// person typed as their first message.
let storeKey: string | null = null
let storeOwner: Owner | null = null

type Owner = { cwd: string; opener: string }

function readOwner(raw: unknown): Owner | null {
  if (raw === null || typeof raw !== 'object') {
    return null
  }

  const record = raw as { cwd?: unknown; opener?: unknown }

  return typeof record.cwd === 'string' && typeof record.opener === 'string'
    ? { cwd: record.cwd, opener: record.opener }
    : null
}

// How many same-hash slots to try before doing without persistence: more
// colliding conversations than this is already far past a realistic accident.
const MAX_SLOTS = 32

function hashText(text: string): string {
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
function ownerDigest(text: string): string {
  return `v2:${hashText(text)}:${hashText(`\u0000${text}`)}`
}

function sameOwner(stamped: Owner, cwd: string, text: string, digest: string): boolean {
  if (stamped.cwd !== cwd) {
    return false
  }

  if (stamped.opener === digest) {
    return true
  }

  // An entry from before the digest was kept holds the opener itself: match
  // it exactly, and the claim below rewrites it with the digest.
  return !stamped.opener.startsWith('v2:') && stamped.opener === text
}

async function accumulatorKey($: EngineInterface): Promise<string | null> {
  if (storeKey !== null) {
    return storeKey
  }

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

    for (let slot = 0; slot < MAX_SLOTS; slot += 1) {
      const key = slot === 0 ? base : `${base}:${slot + 1}`
      const saved = await $.store.get(key)
      const stamped = readOwner(saved)

      if (stamped !== null && !sameOwner(stamped, cwd, opening.text, digest)) {
        continue
      }

      storeKey = key
      storeOwner = owner

      // Claim the slot at once: a parallel conversation with the same opener
      // must see the owner before this one has priced its first response,
      // or both would pick the same empty slot and overwrite each other. An
      // entry from before owners were kept has none: the first conversation
      // to ask adopts it (its counts are kept), and the stamp names it now.
      try {
        const record = saved !== null && typeof saved === 'object' ? saved : {}
        await $.store.set(key, { ...record, ...owner, savedAt: await $.clock.now() })
      } catch {
        // A refused stamp still leaves the key usable for this load.
      }

      return key
    }

    return null
  } catch {
    return null
  }
}

// True while this load has not yet read its store entry back: the row starts
// empty when the state did not survive, and the stored total is added to
// whatever this load counts before it.
let restoreNeeded = false
// The one restore in flight: concurrent callers (session.start, turn.start,
// a response settling) share it, so the stored total is added exactly once.
let restoring: Promise<void> | null = null

async function writeReading($: EngineInterface): Promise<void> {
  // A response can end before the store was read (session.start runs before
  // the transcript is there to name the conversation): settle it first, so
  // the write carries the old total rather than replacing it.
  await restoreReading($)

  const key = await accumulatorKey($)

  if (key === null) {
    return
  }

  try {
    const row = await read($, reading)
    const savedAt = await $.clock.now()
    await $.store.set(key, {
      usage: row.usage,
      customUsd: row.customUsd,
      model: row.model,
      savedAt,
      // The owner the slot was claimed with, so the next load can tell this
      // conversation from a colliding one.
      ...(storeOwner ?? {}),
    })
  } catch {
    // A refused write costs the next restart, never the row on screen.
  }
}

// Writes queue behind one another. Two responses (or a subagent's turn and a
// main-loop step) can settle before the first write lands; without a queue the
// older snapshot could arrive last and replace the newer total.
let persistQueue: Promise<void> = Promise.resolve()

function persistReading($: EngineInterface): Promise<void> {
  // One write at a time, each reading the row when its turn comes. A failure
  // never breaks the chain or surfaces as an unhandled rejection.
  const next = persistQueue.then(() => writeReading($).catch(() => undefined))

  persistQueue = next

  return next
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

function restoreReading($: EngineInterface): Promise<void> {
  if (!restoreNeeded) {
    return Promise.resolve()
  }

  if (restoring === null) {
    restoring = doRestore($).finally(() => {
      restoring = null
    })
  }

  return restoring
}

async function doRestore($: EngineInterface): Promise<void> {
  const key = await accumulatorKey($)

  if (key === null) {
    return
  }

  restoreNeeded = false

  try {
    const saved = await $.store.get(key)

    if (saved === null || typeof saved !== 'object') {
      return
    }

    const record = saved as { usage?: unknown; tokens?: unknown; customUsd?: unknown; model?: unknown }
    const model = typeof record.model === 'string' ? record.model : null
    // The current save holds a row per model; an older one holds three totals.
    const current = readTable(record.usage)
    const legacy = readLegacyTokens(record.tokens)
    const stored = current !== null && Object.keys(current).length > 0
      ? current
      : legacy !== null
        ? legacyTable(legacy, model)
        : null

    if (stored === null) {
      return
    }

    const customUsd = typeof record.customUsd === 'number' ? record.customUsd : 0

    // The state was empty when this load began, so whatever it holds now is
    // this load's own count: the stored counts go on top of it.
    await update($, reading, row => ({
      ...row,
      usage: mergeTables(row.usage, stored),
      customUsd: customUsd + row.customUsd,
      model: model ?? row.model,
    }))

    // With the plugin's own rates in force, the restored counts are priced
    // here, each model at its own row, rather than left on the engine's
    // ledger, which would read as dollars under the chosen symbol.
    const active = withRates(await loadPricing($), await savedRates($), fxOf(await read($, reading)))

    if (active !== null && hasRates(active)) {
      await update($, reading, row => priceWith(row, active))
    }
  } catch {
    // Nothing saved, or a store that cannot be read: the session starts fresh.
  }
}

// ---- the selection every session shares ----------------------------------
// The six switches are one setting, not one per session: a toggle writes it to
// `$.store`, and every session reads it back at its start and on a timer.
const FIELDS_KEY = 'fields'
const FIELD_SYNC_MS = 3000
// Registered once per module load: a second session.start within the same
// load must not stack another timer on the first. A reload or a respawn is a
// fresh module and registers its own.
let syncStarted = false

async function savedFields($: EngineInterface): Promise<Fields | null> {
  try {
    return readFields(await $.store.get(FIELDS_KEY))
  } catch {
    return null
  }
}

async function saveFields($: EngineInterface, fields: Fields): Promise<void> {
  try {
    await $.store.set(FIELDS_KEY, fields)
  } catch {
    // A refused write leaves the other sessions as they were.
  }
}

// ---- rates typed in the band ----------------------------------------------
// The four prices live in `$.store` too, so every session prices the same and
// a value survives a restart. They become the fallback row of the pricing
// table: a model-specific row in pricing.json still wins.
const RATES_KEY = 'rates'

// What the menu saves: a row per model, plus one for any model it does not
// name. An earlier version stored a single flat row, which reads as the
// fallback.
function readStoredPricing(raw: unknown): StoredPricing | null {
  const flat = readRates(raw)

  if (flat !== null) {
    return { fallback: flat }
  }

  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return null
  }

  const record = raw as { models?: unknown; fallback?: unknown }
  const stored: StoredPricing = {}
  const models = record.models

  if (models !== null && typeof models === 'object' && !Array.isArray(models)) {
    const rows: Record<string, Rates> = {}

    for (const [model, row] of Object.entries(models)) {
      const rates = readRates(row)

      if (rates !== null && isModelKey(model)) {
        rows[model] = rates
      }
    }

    if (Object.keys(rows).length > 0) {
      stored.models = rows
    }
  }

  const fallback = readRates(record.fallback)

  if (fallback !== null) {
    stored.fallback = fallback
  }

  return stored.models === undefined && stored.fallback === undefined ? null : stored
}

async function savedRates($: EngineInterface): Promise<StoredPricing | null> {
  try {
    return readStoredPricing(await $.store.get(RATES_KEY))
  } catch {
    return null
  }
}

async function saveRates($: EngineInterface, rates: StoredPricing): Promise<void> {
  try {
    await $.store.set(RATES_KEY, rates)
  } catch {
    // A refused write costs the next session the value, never this row.
  }
}

function sameRateRow(a: Rates | undefined, b: Rates | undefined): boolean {
  if (a === undefined || b === undefined) {
    return a === b
  }

  return a.input === b.input
    && a.output === b.output
    && a.cacheRead === b.cacheRead
    && a.cacheWrite === b.cacheWrite
}

function sameRates(a: StoredPricing | null, b: StoredPricing | null): boolean {
  if (a === null || b === null) {
    return a === b
  }

  if (!sameRateRow(a.fallback, b.fallback)) {
    return false
  }

  const left = a.models ?? {}
  const right = b.models ?? {}
  const names = new Set([...Object.keys(left), ...Object.keys(right)])

  for (const name of names) {
    if (!sameRateRow(left[name], right[name])) {
      return false
    }
  }

  return true
}

// ---- the unit the costs are shown in --------------------------------------
const CURRENCY_KEY = 'currency'

async function savedCurrency($: EngineInterface): Promise<'usd' | 'cny' | null> {
  try {
    const raw = await $.store.get(CURRENCY_KEY)

    return raw === 'usd' || raw === 'cny' ? raw : null
  } catch {
    return null
  }
}

async function saveCurrency($: EngineInterface, currency: 'usd' | 'cny'): Promise<void> {
  try {
    await $.store.set(CURRENCY_KEY, currency)
  } catch {
    // A refused write leaves the other sessions as they were.
  }
}

// ---- the yuan-per-dollar the ledger's figures are shown at ----------------
const FX_KEY = 'exchangeRate'
const DEFAULT_FX = 7.2

async function savedExchangeRate($: EngineInterface): Promise<number | null> {
  try {
    const raw = await $.store.get(FX_KEY)

    return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : null
  } catch {
    return null
  }
}

async function saveExchangeRate($: EngineInterface, rate: number): Promise<void> {
  try {
    await $.store.set(FX_KEY, rate)
  } catch {
    // A refused write leaves the other sessions as they were.
  }
}

// ---- pruning the archive --------------------------------------------------
// A conversation's entry is kept while it may still be resumed; one untouched
// for a month is dropped, so abandoned chats do not pile up forever.
const ENTRY_TTL_MS = 30 * 24 * 60 * 60_000

async function pruneEntries($: EngineInterface): Promise<void> {
  try {
    const now = await $.clock.now()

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

// The active table this load prices at, and the file's table alone so a rate
// typed in the band can always be merged back in over it. Kept per `register`
// call, so two sessions in one process never price from each other's table.
type PricingState = {
  active: Pricing | null
  file: Pricing | null
}

// Rebuilds the active table for the row's currency and reprices what the row
// has already counted. The file's dollar rows move with the currency at once;
// the ledger needs no reprice because the renderer converts it.
async function refreshPricing($: EngineInterface, state: PricingState): Promise<void> {
  const row = await read($, reading)
  state.active = withRates(state.file, row.rates, fxOf(row))
  const active = state.active

  if (active !== null && hasRates(active)) {
    if (Object.keys(row.usage).length > 0) {
      await update($, reading, current => priceWith(current, active))
    }

    return
  }

  if (row.pricedBy === 'custom') {
    // The last rate row went away (this menu or another session's): the
    // engine's ledger prices the row again.
    const usage = await $.session.usage()
    const multiplier = active !== null ? active.multiplier : 1
    const engineUsd = usage.cost?.usd ?? null

    await update($, reading, current => ({
      ...current,
      customUsd: 0,
      pricedBy: 'ledger' as const,
      sessionUsd: engineUsd !== null ? engineUsd * multiplier : current.sessionUsd,
      turnUsd: null,
    }))
  }
}

export const register: Register = on => {
  // The session's total when the main loop's current turn began; the module's
  // own, so a reload starts the turn's cost afresh.
  let turnStartUsd: number | null = null
  const pricingState: PricingState = { active: null, file: null }
  const warned = new Set<string>()

  // `$` may be spelled only at the call site, so the helper answers the line
  // and the hook logs it.
  const unpricedNote = (model: string): string | null => {
    if (warned.has(model)) {
      return null
    }

    warned.add(model)

    return `cc-statistics: no pricing row matches ${model}; its tokens are priced at $0`
  }

  on('session.start', async ($, e, next) => {
    const result = await next(e)
    const usage = await $.session.usage()
    turnStartUsd = usage.cost?.usd ?? null
    pricingState.file = await loadPricing($)
    const active = withRates(pricingState.file, await savedRates($))
    const isCustom = active !== null && hasRates(active)
    // The plugin starts again on a reload and on a worker respawn, both inside
    // the same session: keep what the row already counted instead of zeroing
    // it, or every reload reads as a reset. A row that is empty here lost its
    // state, and the store's total is waiting for it.
    restoreNeeded = Object.keys((await read($, reading)).usage).length === 0
    await restoreReading($)
    await update($, reading, row => ({
      ...row,
      // The ledger's figure is dollars; with the menu's rates in force the
      // restore has just priced the tokens and must not be overwritten.
      sessionUsd: isCustom ? row.sessionUsd : (usage.cost?.usd ?? row.sessionUsd),
    }))
    // Follow the selection another session saved, then keep following it.
    const shared = await savedFields($)

    if (shared !== null && !sameFields(shared, (await read($, reading)).fields)) {
      await update($, reading, row => ({ ...row, fields: shared }))
    }

    const sharedRates = await savedRates($)
    await update($, reading, row => (sameRates(row.rates, sharedRates) ? row : { ...row, rates: sharedRates }))

    const sharedCurrency = await savedCurrency($)

    if (sharedCurrency !== null && (await read($, reading)).currency !== sharedCurrency) {
      await update($, reading, row => ({ ...row, currency: sharedCurrency }))
    }

    const sharedFx = await savedExchangeRate($)

    if (sharedFx !== null) {
      await update($, reading, row => (row.exchangeRate === sharedFx ? row : { ...row, exchangeRate: sharedFx }))
    }

    // The shared settings are in force now: price this load's restored counts
    // in their currency rather than the default one.
    await refreshPricing($, pricingState)

    if (!syncStarted) {
      syncStarted = true
      $.clock.every(FIELD_SYNC_MS, async () => {
        const [saved, rates, currency, fx] = await Promise.all([
          savedFields($),
          savedRates($),
          savedCurrency($),
          savedExchangeRate($),
        ])
        const row = await read($, reading)
        const fields = saved ?? row.fields
        const nextCurrency = currency ?? row.currency
        const nextFx = fx ?? row.exchangeRate

        if (sameFields(row.fields, fields)
          && sameRates(row.rates, rates)
          && row.currency === nextCurrency
          && row.exchangeRate === nextFx) {
          return
        }

        await update($, reading, current => ({
          ...current,
          fields,
          rates,
          currency: nextCurrency,
          exchangeRate: nextFx,
        }))
        // A rate, currency or fx another session saved reprices the row here,
        // not at the next turn.
        await refreshPricing($, pricingState)
      })
    }

    // Ask behind the turn, not inside it: the answer lands in the row.
    void checkUpdate($)
    void pruneEntries($)

    return result
  })

  // A /clear (or a resume taking the process) starts a fresh session with no
  // `session.start`: what the row showed belonged to the one that ended.
  on('session.end', async ($, e, next) => {
    const result = await next(e)

    if (e.reason === 'clear' || e.reason === 'resume') {
      // A /clear starts over for good: the stored total goes with it. A resume
      // keeps the store, and the session that takes over reads it back.
      if (e.reason === 'clear') {
        const key = await accumulatorKey($)

        if (key !== null) {
          try {
            await $.store.delete(key)
          } catch {
            // Nothing stored, or a store that refuses: the row still clears.
          }
        }
      }

      // The next conversation names its own store entry: the ended one's key
      // must not carry its counts into a /clear's new chat. A resume keeps
      // the conversation, so the cleared row reads the stored counts back.
      storeKey = null
      restoreNeeded = e.reason === 'resume'
      turnStartUsd = null
      await update($, reading, () => ({ ...EMPTY }))
    }

    return result
  })

  on('turn.start', async ($, e, next) => {
    const result = await next(e)

    if (e.agentId !== undefined) {
      return result
    }

    // Throttled: at most one CLI call every few minutes, never per draw.
    void checkUpdate($)
    // The transcript names the conversation here even when session.start ran
    // before it was there.
    void restoreReading($)
    pricingState.file = await loadPricing($)
    const opening = await read($, reading)
    pricingState.active = withRates(pricingState.file, opening.rates, fxOf(opening))
    const active = pricingState.active

    if (active !== null && hasRates(active)) {
      // The plugin prices the turn's responses itself, so the row counts from
      // what it has priced, not from the engine's ledger.
      turnStartUsd = null
      await update($, reading, row => priceWith({
        ...row,
        ttftMs: null,
        tps: null,
        turnUsage: {},
        // The turn's first request is about to leave: the row waits, not dashes.
        isStreaming: true,
      }, active))

      return result
    }

    const usage = await $.session.usage()
    // A multiplier alone still scales the engine's ledger, which is dollars.
    turnStartUsd = usage.cost?.usd ?? null
    await update($, reading, row => ({
      ...row,
      ttftMs: null,
      tps: null,
      sessionUsd: turnStartUsd ?? row.sessionUsd,
      turnUsd: null,
      turnUsage: {},
      isStreaming: true,
      pricedBy: 'ledger' as const,
    }))

    return result
  })

  // A main-loop request, watched as it streams: the first output chunk dates
  // the time to first token, the stop chunk carries the tokens and the cost.
  on('turn.step', async function* ($, e, next) {
    if (e.agentId !== undefined) {
      return yield* next(e)
    }

    const sentAt = await $.clock.now()
    let firstAt: number | null = null
    let estimated = 0
    let chunks = 0
    let settled = false

    const stream = next(e)
    try {
      for await (const chunk of stream) {
        const isOutput = chunk.kind === 'text'
          || chunk.kind === 'thinking'
          || chunk.kind === 'tool'
          || chunk.kind === 'input'

        if (chunk.kind === 'text' || chunk.kind === 'thinking') {
          estimated += estimateTokens(chunk.text)
        } else if (chunk.kind === 'input') {
          estimated += estimateTokens(chunk.json)
        }

        if (isOutput) {
          chunks += 1

          if (firstAt === null) {
            firstAt = await $.clock.now()
            const ttftMs = firstAt - sentAt
            await update($, reading, row => ({ ...row, ttftMs, isStreaming: true }))
          } else if (chunks % LIVE_EVERY === 0) {
            // A live estimate: weighted characters over the stream's elapsed
            // time, which the stop chunk's counted tokens replace.
            const elapsedMs = (await $.clock.now()) - firstAt

            if (elapsedMs >= 400) {
              const tps = estimated / (elapsedMs / 1000)
              await update($, reading, row => ({ ...row, tps, isStreaming: true }))
            }
          }
        }

        if (chunk.kind === 'stop') {
          const stoppedAt = await $.clock.now()
          const usage = chunk.usage
          const outputTokens = usage?.output_tokens ?? null
          const windowMs = stoppedAt - (firstAt ?? sentAt)
          const tps = outputTokens !== null && windowMs > 0
            ? outputTokens / (windowMs / 1000)
            : null
          const ttftMs = firstAt === null ? null : firstAt - sentAt
          const active = pricingState.active

          if (active !== null && hasRates(active)) {
            // Priced here at the person's own rates, each model at its own row.
            const note = usage !== null && ratesFor(active, usage.model) === null
              ? unpricedNote(usage.model)
              : null

            if (note !== null) {
              $.ui.log(note)
            }

            // The costs follow the tokens at each model's rates, so a reprice
            // (a saved rate, a restore) can never leave them behind.
            await update($, reading, row => priceWith({
              ...row,
              // The row describes the latest request, as the README says; a
              // step that saw no token keeps the one before it.
              ttftMs: ttftMs ?? row.ttftMs,
              tps,
              isStreaming: false,
              usage: usage === null ? row.usage : addUsage(row.usage, usage),
              turnUsage: usage === null ? row.turnUsage : addUsage(row.turnUsage, usage),
              model: usage === null ? row.model : usage.model,
            }, active))
            void persistReading($)
          } else {
            // The engine's ledger, scaled when the file names a multiplier.
            const session = await $.session.usage()
            const engineUsd = session.cost?.usd ?? null
            const multiplier = active !== null ? active.multiplier : 1
            const sessionUsd = engineUsd !== null ? engineUsd * multiplier : null
            const delta = turnCost(engineUsd, turnStartUsd)
            const turnUsd = delta !== null ? delta * multiplier : null

            await update($, reading, row => ({
              ...row,
              ttftMs: ttftMs ?? row.ttftMs,
              tps,
              isStreaming: false,
              usage: usage === null ? row.usage : addUsage(row.usage, usage),
              turnUsage: usage === null ? row.turnUsage : addUsage(row.turnUsage, usage),
              model: usage === null ? row.model : usage.model,
              sessionUsd: sessionUsd ?? row.sessionUsd,
              turnUsd,
              // A multiplier alone still scales the engine's ledger, which is
              // dollars: the renderer converts it like any ledger figure.
              pricedBy: 'ledger' as const,
            }))
            void persistReading($)
          }

          settled = true
        }

        yield chunk
      }
    } finally {
      // A stream that throws (or is cut off) must not leave the row waiting on
      // a response that will never finish.
      if (!settled) {
        await update($, reading, row => ({
          ...row,
          ttftMs: firstAt === null ? row.ttftMs : firstAt - sentAt,
          isStreaming: false,
        }))
      }
    }

    const result = await stream.result

    return result
  })

  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    const active = pricingState.active

    // A subagent's own requests are not watched as steps here, so its summed
    // usage is added whole; the main loop's steps already counted themselves.
    if (e.agentId !== undefined) {
      const usage = e.usage

      if (usage !== undefined) {
        if (active !== null && hasRates(active)) {
          const note = ratesFor(active, usage.model) === null ? unpricedNote(usage.model) : null

          if (note !== null) {
            $.ui.log(note)
          }

          await update($, reading, row => priceWith({
            ...row,
            usage: addUsage(row.usage, usage),
            turnUsage: addUsage(row.turnUsage, usage),
          }, active))
          void persistReading($)
        } else {
          await update($, reading, row => ({ ...row, usage: addUsage(row.usage, usage) }))
          void persistReading($)
        }
      }

      return result
    }

    // Each response priced itself above: the ledger is not the source then.
    if (active !== null && hasRates(active)) {
      return result
    }

    const session = await $.session.usage()
    const engineUsd = session.cost?.usd ?? null
    const multiplier = active !== null ? active.multiplier : 1
    const sessionUsd = engineUsd !== null ? engineUsd * multiplier : null
    const delta = turnCost(engineUsd, turnStartUsd)
    const turnUsd = delta !== null ? delta * multiplier : null

    await update($, reading, row => ({
      ...row,
      sessionUsd: sessionUsd ?? row.sessionUsd,
      turnUsd,
      isStreaming: false,
      // Even scaled by a multiplier, the ledger's figures are dollars.
      pricedBy: 'ledger' as const,
    }))

    return result
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) {
      return next(e)
    }

    const row = await read($, reading)
    const { Box, Button, Input, Text } = $.ui.resolve(e)
    const ttft = row.ttftMs !== null ? seconds(row.ttftMs) : row.isStreaming ? '…' : '—'
    const tps = row.tps !== null
      ? `${rate(row.tps)} token/s`
      : row.isStreaming ? '…' : '—'
    const totals = totalsOf(row.usage)
    const moved = totals.input + totals.output
    const tokens = moved > 0 ? count(moved) : '—'
    const cache = percent(totals.cached, totals.input)
    // The switch redraws the row at once. The engine's ledger counts dollars,
    // so under ¥ its figures are converted at the menu's exchange rate; custom
    // rates were typed in the chosen currency already and pass through.
    const symbol = row.currency === 'cny' ? '¥' : '$'
    const fx = row.currency === 'cny' && row.pricedBy === 'ledger' ? row.exchangeRate : 1
    const turn = row.turnUsd !== null ? money(row.turnUsd * fx, symbol) : '—'
    const session = row.sessionUsd !== null ? money(row.sessionUsd * fx, symbol) : '—'

    // The band's one action: pull the installed plugin's next version, then
    // say how it lands. A folder install reads its folder, so this is mostly
    // a no-op there; a marketplace install fetches the new copy.
    const runUpdate = async (): Promise<void> => {
      try {
        const result = await $.process.run(
          ['claude', 'plugin', 'update', $.plugin.name],
          { timeoutMs: 120_000 },
        )
        const line = (result.stdout || result.stderr)
          .trim()
          .split(/\r?\n/)
          .filter(part => part.trim() !== '')
          .pop()

        if (result.exitCode === 0) {
          // Clear the button first, then ask the CLI again past the throttle,
          // then ask for the redraw: whichever of these the surface honours,
          // the row stops offering the version it just took.
          await update($, reading, row => ({ ...row, updateVersion: null }))
          lastCheckAt = null
          void checkUpdate($)
          $.ui.invalidate('ui.render')
        }

        $.ui.toast(result.exitCode === 0
          ? `${line ?? 'Updated'} — run /reload-plugins to apply`
          : `Update failed: ${line ?? `exit ${result.exitCode}`}`)
      } catch (error) {
        $.ui.toast(`Cannot run claude: ${error instanceof Error ? error.message : String(error)}`)
      }
    }

    // No newer version, no button: the slot keeps a blank Text so the tree's
    // shape does not change.
    const action = row.updateVersion !== null
      ? <Button key="update" label={`update ${row.updateVersion}`} onPress={runUpdate} />
      : <Text> </Text>

    // The menu on the left turns each reading on or off. A hidden reading
    // draws an empty Text, so the row's shape never changes.
    const f = row.fields

    const toggleMenu = (): void => {
      void update($, reading, row => ({ ...row, isMenuOpen: !row.isMenuOpen }))
    }

    const toggleField = async (name: keyof Fields): Promise<void> => {
      const written = await update($, reading, row => {
        const fields: Fields = { ...row.fields }
        fields[name] = !fields[name]

        return { ...row, fields }
      })
      // The other sessions read this key back on their own clock.
      void saveFields($, written.fields)
    }

    // A rate typed here becomes this session's fallback row at once, and the
    // other sessions pick it up from the store.
    const submitRate = async (name: keyof Rates, text: string): Promise<void> => {
      const trimmed = text.trim()
      const value = Number(trimmed)

      if (trimmed === '' || !Number.isFinite(value) || value < 0) {
        $.ui.toast('Enter a non-negative number (per 1M tokens, in the chosen currency)')

        return
      }

      // The row binds to the model it is showing: the one that answered last,
      // or the session's own before any answer.
      const row0 = await read($, reading)
      const model = row0.model

      if (model === null) {
        $.ui.toast('No model yet — send a message first')

        return
      }

      // Start from the row actually in force for this model — the file's
      // matching row or fallback included, not just the fallback — so editing
      // one field never zeroes the other three. Menu rows are already in the
      // chosen currency; the file's are scaled into it here.
      const effective = withRates(pricingState.file, row0.rates, fxOf(row0))
      const base = effective === null ? null : ratesFor(effective, model)
      const stored: StoredPricing = { ...(row0.rates ?? {}) }
      const models = { ...(stored.models ?? {}) }
      const rates: Rates = { ...(base ?? ZERO_RATES) }
      rates[name] = value
      models[model] = rates
      const entry: StoredPricing = { ...stored, models }

      await update($, reading, row => {
        const drafts = { ...row.drafts }
        delete drafts[name]

        return { ...row, rates: entry, drafts }
      })
      void saveRates($, entry)
      pricingState.active = withRates(pricingState.file, entry, fxOf(row0))
      const active = pricingState.active

      if (active === null) {
        return
      }

      // The row reprices what it already counted, each model at its own row's
      // rates — the model just edited and every other one alike.
      await update($, reading, row => priceWith(row, active))
    }

    // Every keystroke lands here, so a redraw from the streaming turn cannot
    // wipe what is being typed before Enter submits it.
    const setDraft = async (name: keyof Rates, text: string): Promise<void> => {
      await update($, reading, row => ({ ...row, drafts: { ...row.drafts, [name]: text } }))
    }

    const setCurrency = async (value: 'usd' | 'cny'): Promise<void> => {
      await update($, reading, row => ({ ...row, currency: value }))
      void saveCurrency($, value)
      // The file's dollar rows move with the symbol, so the counts are priced
      // again at once; the ledger needs no reprice, the renderer converts it.
      await refreshPricing($, pricingState)
    }

    const setFxDraft = async (text: string): Promise<void> => {
      await update($, reading, row => ({ ...row, drafts: { ...row.drafts, fx: text } }))
    }

    const submitFx = async (text: string): Promise<void> => {
      const trimmed = text.trim()
      const value = Number(trimmed)

      if (trimmed === '' || !Number.isFinite(value) || value <= 0) {
        $.ui.toast('Enter a positive number for the exchange rate')

        return
      }

      await update($, reading, row => {
        const drafts = { ...row.drafts }
        delete drafts.fx

        return { ...row, exchangeRate: value, drafts }
      })
      void saveExchangeRate($, value)
      // The file's rows are converted at the new rate; reprice them now.
      await refreshPricing($, pricingState)
    }

    // Drop every rate typed in the band: pricing.json takes over again, or the
    // engine's ledger when the file has none. The other sessions follow from
    // the store on their own clock.
    const resetRates = async (): Promise<void> => {
      try {
        await $.store.delete(RATES_KEY)
      } catch {
        // A store that refuses still leaves this session's row reverted.
      }

      await update($, reading, row => ({ ...row, rates: null, drafts: {} }))
      // The file may have changed since the last turn; take its current table
      // and price whatever it (or the ledger) now says.
      pricingState.file = await loadPricing($)
      await refreshPricing($, pricingState)
      void persistReading($)
    }

    // The field shows the rate actually in force for this model, matched the
    // same way the costs are: the menu's own row for it, else the file's
    // matching row (scaled into the chosen currency), else a fallback.
    const effective = withRates(pricingState.file, row.rates, fxOf(row))
    const inForce = row.model === null || effective === null
      ? null
      : ratesFor(effective, row.model)
    const rateText = (name: keyof Rates): string => {
      const draft = row.drafts[name]

      if (draft !== undefined) {
        return draft
      }

      const value = inForce === null ? undefined : inForce[name]

      return value === undefined ? '' : String(value)
    }

    const menu = (
      <Box flexDirection="column" gap="xs">
        <Box gap="xs" paddingX={1}>
          <Button key="f-ttft" label={`${f.ttft ? '✓' : '·'} ttft`} onPress={() => toggleField('ttft')} />
          <Button key="f-tps" label={`${f.tps ? '✓' : '·'} tps`} onPress={() => toggleField('tps')} />
          <Button key="f-tokens" label={`${f.tokens ? '✓' : '·'} tokens`} onPress={() => toggleField('tokens')} />
          <Button key="f-cache" label={`${f.cache ? '✓' : '·'} cache`} onPress={() => toggleField('cache')} />
          <Button key="f-turn" label={`${f.turn ? '✓' : '·'} turn`} onPress={() => toggleField('turn')} />
          <Button key="f-session" label={`${f.session ? '✓' : '·'} session`} onPress={() => toggleField('session')} />
        </Box>
        <Box gap="sm" paddingX={1}>
          <Button
            key="cur-usd"
            label={`${row.currency === 'usd' ? '✓' : '·'} $`}
            onPress={() => setCurrency('usd')}
          />
          <Button
            key="cur-cny"
            label={`${row.currency === 'cny' ? '✓' : '·'} ¥`}
            onPress={() => setCurrency('cny')}
          />
          <Text dimColor>
            {`${row.model === null ? '—' : (row.model.length > 24 ? `${row.model.slice(0, 23)}…` : row.model)} · / 1M tokens`}
          </Text>
          {row.currency === 'cny' ? <Text dimColor>fx</Text> : <Text> </Text>}
          {row.currency === 'cny'
            ? (
              <Input
                key="fx"
                value={row.drafts.fx ?? String(row.exchangeRate)}
                onInput={value => setFxDraft(value)}
                onSubmit={value => submitFx(value)}
              />
            )
            : <Text> </Text>}
          <Button key="reset-rates" label="reset rates" onPress={() => void resetRates()} />
        </Box>
        <Box gap="xs" paddingX={1}>
          <Box width={12}><Text dimColor>input</Text></Box>
          <Input
            key="rate-input"
            value={rateText('input')}
            onInput={value => setDraft('input', value)}
            onSubmit={value => submitRate('input', value)}
          />
          <Box width={12}><Text dimColor>output</Text></Box>
          <Input
            key="rate-output"
            value={rateText('output')}
            onInput={value => setDraft('output', value)}
            onSubmit={value => submitRate('output', value)}
          />
        </Box>
        <Box gap="xs" paddingX={1}>
          <Box width={12}><Text dimColor>cacheRead</Text></Box>
          <Input
            key="rate-cacheRead"
            value={rateText('cacheRead')}
            onInput={value => setDraft('cacheRead', value)}
            onSubmit={value => submitRate('cacheRead', value)}
          />
          <Box width={12}><Text dimColor>cacheWrite</Text></Box>
          <Input
            key="rate-cacheWrite"
            value={rateText('cacheWrite')}
            onInput={value => setDraft('cacheWrite', value)}
            onSubmit={value => submitRate('cacheWrite', value)}
          />
        </Box>
      </Box>
    )

    // The Texts sit straight in a Box, as the band's own examples draw: a
    // fragment or a wrapper Box is laid out as a column on the desktop
    // surface, so each child is a sibling here.
    const line = (
      <Box paddingX={1}>
        <Button key="more" label="☰" dimColor onPress={toggleMenu} />
        <Text>  </Text>
        <Text dimColor>{f.ttft ? 'TTFT ' : ''}</Text>
        <Text color="claude">{f.ttft ? ttft : ''}</Text>
        <Text dimColor>{f.tps ? '   TPS ' : ''}</Text>
        <Text color="claude">{f.tps ? tps : ''}</Text>
        <Text dimColor>{f.tokens ? '   tokens ' : ''}</Text>
        <Text color="claude">{f.tokens ? tokens : ''}</Text>
        <Text dimColor>{f.cache ? '   cache ' : ''}</Text>
        <Text color="suggestion">{f.cache ? cache : ''}</Text>
        <Text dimColor>{f.turn ? '   turn ' : ''}</Text>
        <Text color="warning">{f.turn ? turn : ''}</Text>
        <Text dimColor>{f.session ? '   session ' : ''}</Text>
        <Text color="success">{f.session ? session : ''}</Text>
        <Text>  </Text>
        {action}
      </Box>
    )

    // Roughly the columns the wide row takes: each shown label and value, the
    // menu button, spacing and padding. Narrower, the costs move to line two.
    const shown: Array<[boolean, string, string]> = [
      [f.ttft, 'TTFT ', ttft],
      [f.tps, '   TPS ', tps],
      [f.tokens, '   tokens ', tokens],
      [f.cache, '   cache ', cache],
      [f.turn, '   turn ', turn],
      [f.session, '   session ', session],
    ]
    const columns = 7 + shown.reduce((n, [visible, label, value]) => n + (visible ? label.length + value.length : 0), 0)

    if (e.props.bodyColumns >= columns) {
      return row.isMenuOpen ? (
        <Box flexDirection="column" gap="sm">
          {line}
          {menu}
        </Box>
      ) : line
    }

    const first = (
      <Box paddingX={1}>
        <Button key="more" label="☰" dimColor onPress={toggleMenu} />
        <Text>  </Text>
        <Text dimColor>{f.ttft ? 'TTFT ' : ''}</Text>
        <Text color="claude">{f.ttft ? ttft : ''}</Text>
        <Text dimColor>{f.tps ? '   TPS ' : ''}</Text>
        <Text color="claude">{f.tps ? tps : ''}</Text>
        <Text dimColor>{f.tokens ? '   tokens ' : ''}</Text>
        <Text color="claude">{f.tokens ? tokens : ''}</Text>
        <Text dimColor>{f.cache ? '   cache ' : ''}</Text>
        <Text color="suggestion">{f.cache ? cache : ''}</Text>
      </Box>
    )

    const second = (
      <Box paddingX={1}>
        <Text dimColor>{f.turn ? 'turn ' : ''}</Text>
        <Text color="warning">{f.turn ? turn : ''}</Text>
        <Text dimColor>{f.session ? '   session ' : ''}</Text>
        <Text color="success">{f.session ? session : ''}</Text>
        <Text>  </Text>
        {action}
      </Box>
    )

    return row.isMenuOpen ? (
      <Box flexDirection="column" gap="sm">
        {first}
        {second}
        {menu}
      </Box>
    ) : (
      <Box flexDirection="column">
        {first}
        {second}
      </Box>
    )
  })
}
