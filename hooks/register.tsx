import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Fields, Rates, Reading, StoredPricing, UsageCounts } from '../types'
import { sameFields } from './fields'
import {
  endConversation,
  generation,
  persistEntry,
  pruneEntries,
  storedEntry,
  storedKey,
} from './persistence'
import type { Entry } from './persistence'
import { hasRates, isModelKey, ratesFor, safeModelId, withRates, withTypedRate } from './pricing'
import type { Pricing } from './pricing'
import { loadPricing } from './pricing-file'
import {
  clearRates,
  hasPendingSettingsWrite,
  loadSettings,
  mergeRates,
  saveCurrency,
  saveExchangeRate,
  saveFields,
  savedRates,
  sameRates,
  SETTINGS_SYNC_MS,
  settingsRevision,
  settleSettings,
} from './prefs'
import { EMPTY, priceWith, READING_SHAPE, speedOf, turnDelta, withCurrency, withRateDraft } from './reading'
import { checkForUpdate, resetUpdateCheck, updateTarget } from './update'
import { addUsage, estimateTokens, mergeTables } from './usage'
import { renderBand } from './view'

// How often the row refreshes while a response streams (in chunks, so no
// clock read rides along with every piece). The live estimate weights each
// character by the script it belongs to (usage.ts); the stop chunk's counted
// tokens replace it.
const LIVE_EVERY = 32

// A store, filesystem or ledger call that has not answered in this long must
// not hold session startup, a turn, or /clear forever.
const IO_TIMEOUT_MS = 1500

// The band's one value: a write redraws the row the hook read it in. The
// engine's scan wants the atom declared in the file that reads and writes it,
// so it sits here rather than in a helper module.
const reading = atom(
  { plugin: 'cc-statistics', key: 'reading' } as const,
  EMPTY,
  { shape: READING_SHAPE },
)

// A handler that fails must not take the band down with an unhandled rejection.
function quietly(work: Promise<unknown>): void {
  void work.catch(() => undefined)
}

// Store work that must not hold the first request forever: the reply goes on
// without the reading when the store cannot answer in time.
async function withinMs<T>($: EngineInterface, work: Promise<T>, ms: number): Promise<T | undefined> {
  // Silence a rejection that arrives after the timeout has already won.
  void work.catch(() => undefined)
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

// The one complaint about a band update that failed, so a repeated failure in
// a streaming turn does not flood the log.
let viewWarned = false

function viewFailureLine(error: unknown): string | null {
  if (viewWarned) {
    return null
  }

  viewWarned = true

  return `cc-statistics: the band could not update (${error instanceof Error ? error.message : String(error)})`
}

/**
 * Reports a failed band update through the handler's own logger. The band is
 * a view: a failure there must never become a failed session, turn or reply.
 */
function logViewFailure(log: (line: string) => void, error: unknown): void {
  const line = viewFailureLine(error)

  if (line === null) {
    return
  }

  try {
    log(line)
  } catch {
    // The log is best-effort too.
  }
}

/** One response's counts with a model row safe to store and draw. */
type ReportedUsage = {
  usage: UsageCounts & { model: string }
  /** The model to show in the menu, or null when the id was unusable. */
  model: string | null
  /** True when the response's model id was missing or could not be a key. */
  unusable: boolean
}

function countOf(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0
}

/**
 * Reads a response's usage without trusting its model id. A provider or an
 * engine version may omit the id, or a relay may report one that cannot be a
 * key; its tokens are still real, so they are counted under `unknown` rather
 * than dropped.
 */
function reportedUsage(raw: unknown): ReportedUsage | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return null
  }

  const record = raw as Record<string, unknown>
  const model = safeModelId(record.model)

  return {
    usage: {
      model,
      input_tokens: countOf(record.input_tokens),
      output_tokens: countOf(record.output_tokens),
      cache_read_input_tokens: countOf(record.cache_read_input_tokens),
      cache_creation_input_tokens: countOf(record.cache_creation_input_tokens),
    },
    model: model === 'unknown' ? null : model,
    unusable: model === 'unknown' && record.model !== 'unknown',
  }
}

// A missing ledger must not discard the response's own token counts, prevent
// settings from loading, or leave the band waiting after a turn ends.
async function ledgerUsd($: EngineInterface): Promise<number | null> {
  try {
    const usage = await withinMs($, $.session.usage(), IO_TIMEOUT_MS)
    const usd = usage?.cost?.usd

    return typeof usd === 'number' && Number.isFinite(usd) ? usd : null
  } catch (error) {
    logViewFailure(line => $.ui.log(line), error)

    return null
  }
}

// ---- the row and its mirror in the store -----------------------------------
// The state this module and its helpers keep — the conversation's slot, its
// restore, its write queue — belongs to one conversation per module load: the
// engine runs one conversation at a time in a process.
//
// True while this load has not yet read its store entry back: the row starts
// empty when the state did not survive, and the stored total is added to
// whatever this load counts before it. A load that never saw `session.start`
// starts here too, so a respawn that keeps the store still reads it back.
let restoreNeeded = true
// The session's total when the main loop's current turn began. Module-level
// like the row above: the engine runs one conversation per module load, and
// the pricing helper needs it when a custom-priced turn falls back to the
// ledger.
let turnStartUsd: number | null = null
// The one restore in flight: concurrent callers (session.start, turn.start,
// a response settling) share it, so the stored total is added exactly once.
let restoring: Promise<void> | null = null

async function doRestore(
  $: EngineInterface,
  pricing?: Pricing | null,
  stored?: StoredPricing | null,
): Promise<void> {
  const at = generation()
  let entry: Entry | null | undefined

  try {
    entry = await storedEntry($)
  } catch {
    // A store that cannot be read now is asked again at the next call, so a
    // later write cannot replace a total nobody has seen.
    return
  }

  if (generation() !== at) {
    return
  }

  if (entry === undefined) {
    // The transcript cannot name this conversation yet. Leave the restore
    // pending, so the total stored under the name it later gets is read back
    // before any write can replace it.
    return
  }

  if (entry === null) {
    restoreNeeded = false

    return
  }

  try {
    // The state was empty when this load began, so whatever it holds now is
    // this load's own count: the stored counts go on top of it. Re-check the
    // generation when applying so a resume or clear cannot receive old counts.
    let merged = false

    await update($, reading, row => {
      if (generation() !== at) {
        merged = false

        return row
      }

      merged = true

      return {
        ...row,
        usage: mergeTables(row.usage, entry.usage),
        model: row.model ?? entry.model,
      }
    })

    if (!merged || generation() !== at) {
      return
    }

    restoreNeeded = false

    // With the plugin's own rates in force, the restored counts are priced
    // here, each model at its own row, rather than left on the engine's
    // ledger, which would read as dollars under the chosen symbol.
    const file = pricing !== undefined ? pricing : ((await withinMs($, loadPricing($), IO_TIMEOUT_MS)) ?? null)
    const rates = stored !== undefined ? stored : await withinMs($, savedRates($), IO_TIMEOUT_MS)

    if (rates === undefined || generation() !== at) {
      // The store could not be read, or the conversation moved on: keep the
      // row as it is rather than repricing it from a guess.
      return
    }

    const row = await read($, reading)

    if (generation() !== at) {
      return
    }

    const active = withRates(file, rates, row.currency, row.exchangeRate)

    if (active !== null && hasRates(active)) {
      await update($, reading, current => (generation() === at ? priceWith(current, active) : current))
    }
  } catch {
    // Nothing saved, or a store that cannot be read: the session starts fresh.
  }
}

/**
 * Adds the stored counts to the row, once per load. The file's table and the
 * menu's rows may be passed in when the caller has just read them.
 */
function restoreReading(
  $: EngineInterface,
  pricing?: Pricing | null,
  stored?: StoredPricing | null,
): Promise<void> {
  if (!restoreNeeded) {
    return Promise.resolve()
  }

  if (restoring === null) {
    let tracked: Promise<void>
    tracked = doRestore($, pricing, stored).finally(() => {
      if (restoring === tracked) {
        restoring = null
      }
    })
    restoring = tracked
  }

  return restoring
}

/**
 * The same, for a load that has just begun: the row's state may have survived
 * a reload while the store entry was never read, and a row that starts empty
 * needs the stored total added.
 */
async function restoreOnStart(
  $: EngineInterface,
  pricing?: Pricing | null,
  stored?: StoredPricing | null,
): Promise<void> {
  const at = generation()
  restoreNeeded = Object.keys((await read($, reading)).usage).length === 0

  if (generation() !== at) {
    return
  }

  await restoreReading($, pricing, stored)
}

// What the store should hold for this conversation, read once a restore in
// flight has settled: a response can end before the store was read
// (session.start runs before the transcript is there to name the
// conversation), and the write must carry the old total rather than replace it.
async function entryNow($: EngineInterface): Promise<Entry | null> {
  await restoreReading($)

  if (restoreNeeded) {
    // The stored total has not been read back (the store could not answer):
    // writing now would replace a total nobody has seen. The next settled
    // response tries again.
    return null
  }

  const row = await read($, reading)

  return { usage: row.usage, model: row.model }
}

/** Queues a write of the row's counts; resolves when it has landed. */
function persistReading($: EngineInterface): Promise<void> {
  return persistEntry($, () => entryNow($))
}

// The active table this load prices at, and the file's table alone so a rate
// typed in the band can always be merged back in over it. Kept per `register`
// call, so two sessions in one process never price from each other's table.
type PricingState = {
  active: Pricing | null
  file: Pricing | null
  fileLoaded: boolean
}

// Loads pricing.json once for a load that has not yet seen session.start or
// turn.start (e.g. a respawned session whose menu is opened before a turn).
async function ensurePricingFile($: EngineInterface, state: PricingState): Promise<void> {
  if (state.fileLoaded) {
    return
  }

  const file = await withinMs($, loadPricing($), IO_TIMEOUT_MS)

  if (file === undefined) {
    return
  }

  state.file = file
  state.fileLoaded = true
}

// Rebuilds the active table for the row's currency and reprices what the row
// has already counted. The file's rows move with the currency at once, and so
// do the menu's, from the unit they were typed in; the ledger needs no reprice
// because the renderer converts it.
async function refreshPricing($: EngineInterface, state: PricingState): Promise<void> {
  const row = await read($, reading)
  state.active = withRates(state.file, row.rates, row.currency, row.exchangeRate)
  const active = state.active

  if (active !== null && hasRates(active)) {
    // Even with no tokens counted yet, switch the row to custom pricing so a
    // stale ledger figure cannot survive under the chosen symbol.
    await update($, reading, current => priceWith(current, active))

    return
  }

  if (row.pricedBy === 'custom') {
    // The last rate row went away (this menu or another session's): the
    // engine's ledger prices the row again.
    const engineUsd = await ledgerUsd($)
    const multiplier = active !== null ? active.multiplier : 1
    // The turn began under the menu's rates; the ledger delta from that
    // baseline still tells what the turn cost, so it need not go blank.
    const delta = turnDelta(engineUsd, turnStartUsd)

    await update($, reading, current => ({
      ...current,
      pricedBy: 'ledger' as const,
      // A figure from the menu's rates is in the chosen currency; it must not
      // survive as if it were a ledger amount, which the renderer converts
      // again under ¥. With no ledger figure, the row shows a dash.
      sessionCost: engineUsd !== null ? engineUsd * multiplier : null,
      turnCost: delta !== null ? delta * multiplier : null,
    }))
  }
}

// The check runs behind a draw; its answer lands in the row.
async function checkUpdate($: EngineInterface): Promise<void> {
  const latest = await checkForUpdate($)

  // Throttled, stuck or failed: keep the answer already on the row.
  if (latest === undefined) {
    return
  }

  await update($, reading, row => (row.updateVersion === latest ? row : { ...row, updateVersion: latest }))
}

// What the other sessions saved, read once: the row follows it when it
// differs, and a rate, currency or fx another session changed reprices the
// row here, not at the next turn.
async function followSettings($: EngineInterface, state: PricingState): Promise<void> {
  try {
    // Do not overwrite an edit this session is still writing to the store.
    if (hasPendingSettingsWrite()) {
      return
    }

    const revision = settingsRevision()
    const settings = await withinMs($, loadSettings($), IO_TIMEOUT_MS)

    // A store that cannot be read is not a store with everything unset: keep
    // the row as it is and ask again on the next tick. A local edit that
    // started while the read was in flight makes this snapshot stale.
    if (settings === null || settings === undefined || hasPendingSettingsWrite() || settingsRevision() !== revision) {
      return
    }

    const row = await read($, reading)
    const fields = settings.fields ?? row.fields
    const rates = settings.rates
    const currency = settings.currency ?? row.currency
    const exchangeRate = settings.exchangeRate ?? row.exchangeRate

    if (sameFields(row.fields, fields)
      && sameRates(row.rates, rates)
      && row.currency === currency
      && row.exchangeRate === exchangeRate) {
      return
    }

    if (hasPendingSettingsWrite() || settingsRevision() !== revision) {
      return
    }

    await ensurePricingFile($, state)

    if (hasPendingSettingsWrite() || settingsRevision() !== revision) {
      return
    }

    await update($, reading, current => ({
      ...withCurrency(current, currency),
      fields,
      rates,
      exchangeRate,
    }))
    await refreshPricing($, state)
  } catch {
    // A tick that cannot run leaves the row as it is until the next one.
  }
}

export const register: Register = on => {
  const pricingState: PricingState = { active: null, file: null, fileLoaded: false }
  const warned = new Set<string>()
  // Whether this load has applied the shared settings, and whether the timer
  // that keeps following them is running. A turn can begin a load that never
  // saw session.start (a respawn), so it applies them itself.
  let settingsApplied = false
  let following = false
  // Set before the first await of an update press, so a double press cannot
  // spawn two `claude plugin update` processes.
  let updatingNow = false

  // `$` may be spelled only at the call site, so the helpers answer the line
  // and the hook logs it.
  const unpricedNote = (model: string): string | null => {
    if (warned.has(model)) {
      return null
    }

    warned.add(model)

    return `cc-statistics: no pricing row matches ${model}; its tokens are priced at $0`
  }

  const unusableNote = (): string | null => {
    const line = 'cc-statistics: a response reported no usable model id; its tokens are counted under unknown'

    if (warned.has(line)) {
      return null
    }

    warned.add(line)

    return line
  }

  on('session.start', async ($, e, next) => {
    const result = await next(e)

    try {
      // One timer per load: each session follows the others on its own clock.
      // A turn that begins the load registers it too. The flag is set only
      // once the timer exists, so a failed registration is retried.
      if (!following) {
        try {
          $.clock.every(SETTINGS_SYNC_MS, () => {
            quietly(followSettings($, pricingState))
          })
          following = true
        } catch (error) {
          logViewFailure(line => $.ui.log(line), error)
        }
      }

      // Everything the start needs, read at once: the ledger, the file and what
      // the other sessions saved. Each is bounded: a store or filesystem that
      // does not answer must not hold the session's startup.
      const [engineUsd, file, settings] = await Promise.all([
        ledgerUsd($),
        withinMs($, loadPricing($), IO_TIMEOUT_MS),
        withinMs($, loadSettings($), IO_TIMEOUT_MS),
      ])
      const usd = engineUsd ?? null
      const loadedFile = file ?? null
      const applied = settings ?? null

      turnStartUsd = usd
      pricingState.file = loadedFile
      pricingState.fileLoaded = file !== undefined
      // The plugin starts again on a reload and on a worker respawn, both inside
      // the same session: keep what the row already counted instead of zeroing
      // it, or every reload reads as a reset. A row that is empty here lost its
      // state, and the store's total is waiting for it.
      await withinMs($, restoreOnStart($, loadedFile, applied === null ? undefined : applied.rates), IO_TIMEOUT_MS)
      let row = await read($, reading)

      if (applied !== null) {
        const fields = applied.fields ?? row.fields
        const currency = applied.currency ?? row.currency
        const exchangeRate = applied.exchangeRate ?? row.exchangeRate
        // Rows saved before their unit was kept were typed in whatever was
        // chosen at the time: name that unit now, so a later switch converts
        // them. The stamp merges, so a rate another session saved meanwhile
        // is not replaced by this older snapshot.
        let rates = applied.rates

        if (rates !== null && rates.currency === undefined) {
          const stamped = { ...rates, currency }
          rates = stamped
          quietly(mergeRates($, (current, fromRecord) => {
            if (fromRecord && current === null) {
              // The shared record's rates were cleared: keep them cleared
              // rather than stamping this older snapshot back in.
              return null
            }

            return current === null || current.currency === undefined
              ? { ...(current ?? stamped), currency }
              : current
          }))
        }

        if (!sameFields(row.fields, fields)
          || !sameRates(row.rates, rates)
          || row.currency !== currency
          || row.exchangeRate !== exchangeRate) {
          row = await update($, reading, current => ({ ...withCurrency(current, currency), fields, rates, exchangeRate }))
        }

        settingsApplied = true
      }

      const active = withRates(loadedFile, row.rates, row.currency, row.exchangeRate)
      const isCustom = active !== null && hasRates(active)
      // A multiplier alone still scales the engine's ledger, which is dollars.
      const multiplier = active !== null ? active.multiplier : 1

      await update($, reading, current => ({
        ...current,
        // The ledger's figure is dollars; with the menu's rates in force the
        // restore has just priced the tokens and must not be overwritten.
        sessionCost: isCustom
          ? current.sessionCost
          : (usd !== null ? usd * multiplier : current.sessionCost),
      }))

      // The shared settings are in force now: price this load's restored counts
      // in their currency rather than the default one.
      await refreshPricing($, pricingState)

      // Ask behind the turn, not inside it: the answer lands in the row.
      quietly(checkUpdate($))
      quietly(pruneEntries($))
    } catch (error) {
      // The band keeps whatever it showed; the session itself goes on.
      logViewFailure(line => $.ui.log(line), error)
    }

    return result
  })

  // A /clear (or a resume taking the process) starts a fresh session with no
  // `session.start`: what the row showed belonged to the one that ended.
  on('session.end', async ($, e, next) => {
    const reason = e.reason === 'clear' || e.reason === 'resume' ? e.reason : null
    // A /clear empties the transcript before this handler resumes, so the
    // entry has to be named while the conversation can still be read.
    let key: string | null = null

    if (reason === 'clear') {
      try {
        key = (await withinMs($, storedKey($), IO_TIMEOUT_MS)) ?? null
      } catch {
        key = null
      }

      // No new restore may start, and the one in flight must finish its slot
      // claim and write before the entry is deleted, or its write could
      // recreate the entry after /clear. A store that never answers must not
      // hold /clear forever: stop waiting, let the epoch move on and clean up
      // any write that lands late.
      restoreNeeded = false

      let inFlight = restoring

      while (inFlight !== null) {
        try {
          const done = await withinMs($, inFlight.then(() => 'done' as const), IO_TIMEOUT_MS)

          if (done === undefined) {
            restoring = null
            break
          }
        } catch {
          // A failed restore changes nothing.
        }

        inFlight = restoring
      }

      // A new chat's slot may have been claimed while the restore settled;
      // its key is only known now. Without this, the delete would miss it.
      if (key === null) {
        try {
          key = (await withinMs($, storedKey($), IO_TIMEOUT_MS)) ?? null
        } catch {
          key = null
        }
      }
    }

    const result = await next(e)

    if (reason !== null) {
      try {
        // A /clear drops the stored total; a resume keeps it for the session
        // that takes over. Either way the next conversation names its own entry.
        await endConversation($, reason, key)
        // The next turn may be the first chance to reserve a fresh slot
        // before a new chat with a reused opener receives its first answer.
        restoreNeeded = true
        turnStartUsd = null
        // The readings belonged to the conversation that ended; the menu's
        // fields, rates, currency and fx are shared choices and stay. The
        // offered update belongs to the plugin installation, not the chat, so
        // it stays too rather than vanishing until the next throttled check.
        await update($, reading, row => ({
          ...EMPTY,
          fields: row.fields,
          rates: row.rates,
          currency: row.currency,
          exchangeRate: row.exchangeRate,
          updateVersion: row.updateVersion,
          isUpdating: row.isUpdating,
        }))
      } catch (error) {
        // A failed store call must not turn /clear into an error.
        logViewFailure(line => $.ui.log(line), error)
      }
    }

    return result
  })

  on('turn.start', async ($, e, next) => {
    const result = await next(e)

    if (e.agentId !== undefined) {
      return result
    }

    const at = generation()
    const updateCurrent = (change: (row: Reading) => Reading): Promise<Reading> =>
      update($, reading, row => (generation() === at ? change(row) : row))

    try {
      // Throttled: at most one CLI call every few minutes, never per draw.
      quietly(checkUpdate($))
      // The transcript names the conversation here even when session.start ran
      // before it was there. Its restore must land before the row is read, or
      // the ledger update below can overwrite the restored cost. Bounded: a
      // store that cannot answer must not hold the first request.
      await withinMs($, restoreReading($), 1500)

      if (generation() !== at) {
        return result
      }

      // Keep following the other sessions on this load's own clock. The flag
      // is set only once the timer exists, and the attempt is made on every
      // turn until it succeeds.
      if (!following) {
        try {
          $.clock.every(SETTINGS_SYNC_MS, () => {
            quietly(followSettings($, pricingState))
          })
          following = true
        } catch (error) {
          logViewFailure(line => $.ui.log(line), error)
        }
      }

      // A load that never saw session.start (a respawn) still has to apply the
      // shared fields, rates, currency and fx before this turn is priced.
      if (!settingsApplied) {
        // Let menu writes queued earlier in this load land first, so they are
        // not overwritten by the snapshot read here.
        await withinMs($, settleSettings(), 1500)
        const settings = (await withinMs($, loadSettings($), 1500)) ?? null

        if (settings !== null) {
          const row = await read($, reading)
          const fields = settings.fields ?? row.fields
          const currency = settings.currency ?? row.currency
          const exchangeRate = settings.exchangeRate ?? row.exchangeRate
          let rates = settings.rates

          if (rates !== null && rates.currency === undefined) {
            const stamped = { ...rates, currency }
            rates = stamped
            quietly(mergeRates($, (current, fromRecord) => {
              if (fromRecord && current === null) {
                return null
              }

              return current === null || current.currency === undefined
                ? { ...(current ?? stamped), currency }
                : current
            }))
          }

          if (!sameFields(row.fields, fields)
            || !sameRates(row.rates, rates)
            || row.currency !== currency
            || row.exchangeRate !== exchangeRate) {
            await updateCurrent(current => ({ ...withCurrency(current, currency), fields, rates, exchangeRate }))
          }

          settingsApplied = true
        }
      }

      const loadedFile = await withinMs($, loadPricing($), IO_TIMEOUT_MS)

      if (loadedFile !== undefined) {
        pricingState.file = loadedFile
        pricingState.fileLoaded = true
      }

      if (generation() !== at) {
        return result
      }

      const start = await read($, reading)

      if (generation() !== at) {
        return result
      }

      pricingState.active = withRates(pricingState.file, start.rates, start.currency, start.exchangeRate)
      const active = pricingState.active

      if (active !== null && hasRates(active)) {
        // The plugin prices the turn's responses itself, so the row counts from
        // what it has priced, not from the engine's ledger.
        turnStartUsd = null
        await updateCurrent(row => priceWith({
          ...row,
          ttftMs: null,
          tps: null,
          turnUsage: {},
          // The turn's first request is about to leave: the row waits, not dashes.
          isStreaming: true,
        }, active))

        // Keep the ledger baseline anyway: if the rates disappear mid-turn,
        // the ledger's turn delta must still be computable.
        const baseline = await ledgerUsd($)

        if (generation() === at) {
          turnStartUsd = baseline
        }

        return result
      }

      const baseline = await ledgerUsd($)

      if (generation() !== at) {
        return result
      }

      // A multiplier alone still scales the engine's ledger, which is dollars.
      const multiplier = active !== null ? active.multiplier : 1

      turnStartUsd = baseline
      await updateCurrent(row => ({
        ...row,
        ttftMs: null,
        tps: null,
        // The row may hold a custom-priced figure; with the ledger pricing
        // again, only a ledger figure can stand beside that provenance.
        sessionCost: baseline !== null ? baseline * multiplier : null,
        turnCost: null,
        turnUsage: {},
        isStreaming: true,
        pricedBy: 'ledger' as const,
      }))
    } catch (error) {
      // The turn goes ahead even when the band cannot follow it.
      logViewFailure(line => $.ui.log(line), error)
    }

    return result
  })

  // A main-loop request, watched as it streams: the first output chunk dates
  // the time to first token, the stop chunk carries the tokens and the cost.
  on('turn.step', async function* ($, e, next) {
    if (e.agentId !== undefined) {
      return yield* next(e)
    }

    // A response still streaming when the conversation ends belongs to that
    // ended conversation: its counts must not land in the new one.
    const at = generation()
    // Re-checked when the update is applied, not only when it is queued: a
    // clear can land during the await in between.
    const updateCurrent = (change: (row: Reading) => Reading): Promise<Reading> =>
      update($, reading, row => (generation() === at ? change(row) : row))

    // Timing is best-effort too: a clock that cannot answer must not keep the
    // reply from streaming.
    const nowMs = async (): Promise<number | null> => {
      try {
        return await $.clock.now()
      } catch {
        return null
      }
    }

    const stream = next(e)
    const sentAt = await nowMs()
    let firstAt: number | null = null
    let estimated = 0
    let chunks = 0
    let settled = false

    // Band bookkeeping is serialized here but never awaited before a chunk is
    // forwarded: a slow state write or ledger read must not hold the reply.
    // Everything is awaited before the step finishes so the row is settled by
    // the time the consumer sees the stream end.
    let trailing: Promise<void> = Promise.resolve()
    const after = (work: () => Promise<void> | void): void => {
      trailing = trailing
        .then(async () => {
          if (generation() !== at) {
            return
          }

          await work()
        })
        .catch(error => {
          logViewFailure(line => $.ui.log(line), error)
        })
    }

    // Every request starts its readings afresh: a later step of the same turn
    // waits with `…` instead of showing the request before it until this one
    // answers. The stop chunk replaces the wait with the measured figures.
    after(async () => {
      await updateCurrent(row => ({ ...row, ttftMs: null, tps: null, isStreaming: true }))
    })

    try {
      for await (const chunk of stream) {
        // The band is a view of this reply, not a part of it: whatever the
        // reading needs must never cut the stream short, so each chunk's
        // bookkeeping gets its own safety net and the chunk is passed on. A
        // conversation that ended under this request is skipped entirely.
        if (generation() !== at) {
          yield chunk
          continue
        }

        try {
          const isOutput = chunk.kind === 'text'
            || chunk.kind === 'thinking'
            || chunk.kind === 'tool'
            || chunk.kind === 'input'

          if (chunk.kind === 'text' || chunk.kind === 'thinking') {
            if (typeof chunk.text === 'string') {
              estimated += estimateTokens(chunk.text)
            }
          } else if (chunk.kind === 'input') {
            if (typeof chunk.json === 'string') {
              estimated += estimateTokens(chunk.json)
            }
          }

          if (isOutput) {
            chunks += 1

            if (firstAt === null) {
              const now = await nowMs()

              if (now !== null) {
                firstAt = now
                const ttft = sentAt !== null ? Math.max(0, now - sentAt) : null
                after(async () => {
                  await updateCurrent(row => ({
                    ...row,
                    ttftMs: ttft,
                    isStreaming: true,
                  }))
                })
              }
            } else if (chunks % LIVE_EVERY === 0) {
              // A live estimate: weighted characters over the stream's elapsed
              // time, which the stop chunk's counted tokens replace. A burst has
              // no stream to time, so it is rated over the whole request instead.
              const now = await nowMs()
              const streamMs = now !== null ? now - firstAt : null
              const requestMs = now !== null && sentAt !== null ? now - sentAt : 0
              const tps = speedOf(estimated, streamMs, requestMs)

              if (streamMs !== null && streamMs >= 400 && tps !== null) {
                after(async () => {
                  await updateCurrent(row => ({ ...row, tps, isStreaming: true }))
                })
              }
            }
          }

          if (chunk.kind === 'stop') {
            const stoppedAt = await nowMs()
            const reported = reportedUsage(chunk.usage)
            const usage = reported?.usage ?? null

            if (reported?.unusable === true) {
              const line = unusableNote()

              if (line !== null) {
                $.ui.log(line)
              }
            }

            const reportedOutput = chunk.usage?.output_tokens
            const outputTokens = typeof reportedOutput === 'number'
              && Number.isFinite(reportedOutput)
              && reportedOutput >= 0
              ? reportedOutput
              : null
            const streamMs = firstAt !== null && stoppedAt !== null ? stoppedAt - firstAt : null
            const requestMs = sentAt !== null && stoppedAt !== null ? stoppedAt - sentAt : 0
            // A reply that arrived in one burst is rated over the whole request:
            // its stream window says nothing about how fast it was generated.
            const tps = speedOf(outputTokens, streamMs, requestMs)
            const ttftMs = firstAt !== null && sentAt !== null ? Math.max(0, firstAt - sentAt) : null
            const active = pricingState.active

            // Priced here at the person's own rates, each model at its own row.
            if (active !== null && hasRates(active)
              && usage !== null && ratesFor(active, usage.model) === null) {
              const line = unpricedNote(usage.model)

              if (line !== null) {
                $.ui.log(line)
              }
            }

            after(async () => {
              if (active !== null && hasRates(active)) {
                // The costs follow the tokens at each model's rates, so a reprice
                // (a saved rate, a restore) can never leave them behind.
                await updateCurrent(row => {
                  const nextRow = {
                    ...row,
                    ttftMs: ttftMs ?? row.ttftMs,
                    tps,
                    isStreaming: false,
                    usage: usage === null ? row.usage : addUsage(row.usage, usage),
                    turnUsage: usage === null ? row.turnUsage : addUsage(row.turnUsage, usage),
                    model: reported?.model ?? row.model,
                  }
                  // A rate saved while the response settled changes the table:
                  // use the one in force now, or the older table would win.
                  const currentActive = pricingState.active

                  return currentActive !== null && hasRates(currentActive)
                    ? priceWith(nextRow, currentActive)
                    : nextRow
                })

                if (generation() === at) {
                  quietly(persistReading($))
                }
              } else {
                // The engine's ledger, scaled when the file names a multiplier.
                const engineUsd = await ledgerUsd($)

                if (generation() !== at) {
                  return
                }

                const delta = turnDelta(engineUsd, turnStartUsd)

                await updateCurrent(row => {
                  const nextRow = {
                    ...row,
                    ttftMs: ttftMs ?? row.ttftMs,
                    tps,
                    isStreaming: false,
                    usage: usage === null ? row.usage : addUsage(row.usage, usage),
                    turnUsage: usage === null ? row.turnUsage : addUsage(row.turnUsage, usage),
                    model: reported?.model ?? row.model,
                  }
                  // Re-check active rates in case the user saved menu rates while
                  // $.session.usage() was awaiting.
                  const currentActive = pricingState.active

                  if (currentActive !== null && hasRates(currentActive)) {
                    return priceWith(nextRow, currentActive)
                  }

                  const multiplier = currentActive !== null ? currentActive.multiplier : 1

                  return {
                    ...nextRow,
                    // Never preserve a custom-priced figure as if it were a ledger
                    // amount: under ¥ the renderer would convert it a second time.
                    sessionCost: engineUsd !== null
                      ? engineUsd * multiplier
                      : (row.pricedBy === 'ledger' ? row.sessionCost : null),
                    turnCost: delta !== null ? delta * multiplier : null,
                    // A multiplier alone still scales the engine's ledger, which is
                    // dollars: the renderer converts it like any ledger figure.
                    pricedBy: 'ledger' as const,
                  }
                })

                if (generation() === at) {
                  quietly(persistReading($))
                }
              }

              settled = true
            })
          }
        } catch (error) {
          logViewFailure(line => $.ui.log(line), error)
        }

        yield chunk
      }
    } finally {
      // Let the queued bookkeeping finish before deciding whether the stream
      // ever settled. A stream that throws (or is cut off) must not leave the
      // row waiting on a response that will never finish.
      await trailing

      if (!settled && generation() === at) {
        try {
          await updateCurrent(row => ({
            ...row,
            ttftMs: firstAt === null || sentAt === null ? row.ttftMs : Math.max(0, firstAt - sentAt),
            isStreaming: false,
          }))
        } catch (error) {
          logViewFailure(line => $.ui.log(line), error)
        }
      }
    }

    const result = await stream.result

    return result
  })

  on('turn.complete', async ($, e, next) => {
    // A completion that arrives after the conversation ended belongs to it.
    const at = generation()
    const updateCurrent = (change: (row: Reading) => Reading): Promise<Reading> =>
      update($, reading, row => (generation() === at ? change(row) : row))
    const result = await next(e)

    try {
      if (generation() !== at) {
        return result
      }

      const active = pricingState.active

      // A subagent's own requests are not watched as steps here, so its summed
      // usage is added whole; the main loop's steps already counted themselves.
      if (e.agentId !== undefined) {
        const reported = reportedUsage(e.usage)
        const usage = reported?.usage

        if (reported?.unusable === true) {
          const line = unusableNote()

          if (line !== null) {
            $.ui.log(line)
          }
        }

        if (usage !== undefined) {
          if (active !== null && hasRates(active) && ratesFor(active, usage.model) === null) {
            const line = unpricedNote(usage.model)

            if (line !== null) {
              $.ui.log(line)
            }
          }

          // The turn is on the ledger now, but its subagent tokens still
          // belong to the turn if menu rates price it before it ends. Re-read
          // the table when the update lands, so a rate saved meanwhile wins.
          await updateCurrent(row => {
            const nextRow = {
              ...row,
              usage: addUsage(row.usage, usage),
              turnUsage: addUsage(row.turnUsage, usage),
            }
            const currentActive = pricingState.active

            return currentActive !== null && hasRates(currentActive)
              ? priceWith(nextRow, currentActive)
              : nextRow
          })
          quietly(persistReading($))
        }

        return result
      }

      // Each response priced itself above: the ledger is not the source then.
      if (active !== null && hasRates(active)) {
        // A main turn that completed without a step (aborted at once) must
        // still stop the band waiting.
        await updateCurrent(row => (row.isStreaming ? { ...row, isStreaming: false } : row))

        return result
      }

      const engineUsd = await ledgerUsd($)
      const delta = turnDelta(engineUsd, turnStartUsd)

      await updateCurrent(row => {
        const currentActive = pricingState.active

        if (currentActive !== null && hasRates(currentActive)) {
          return row.isStreaming ? { ...row, isStreaming: false } : row
        }

        const multiplier = currentActive !== null ? currentActive.multiplier : 1

        return {
          ...row,
          sessionCost: engineUsd !== null
            ? engineUsd * multiplier
            : (row.pricedBy === 'ledger' ? row.sessionCost : null),
          turnCost: delta !== null ? delta * multiplier : null,
          isStreaming: false,
          // Even scaled by a multiplier, the ledger's figures are dollars.
          pricedBy: 'ledger' as const,
        }
      })
    } catch (error) {
      // A completed turn must not be reported as failed over a reading.
      logViewFailure(line => $.ui.log(line), error)
    }

    return result
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) {
      return next(e)
    }

    let row = EMPTY

    try {
      row = await read($, reading)
    } catch (error) {
      // A row that cannot be read still draws: the band shows its empty state.
      logViewFailure(line => $.ui.log(line), error)
    }

    // The band's one action: pull the installed plugin's next version, then
    // say how it lands. A folder install reads its folder, so this is mostly
    // a no-op there; a marketplace install fetches the new copy. The id names
    // the marketplace the check found the plugin under.
    const runUpdate = async (): Promise<void> => {
      // Set synchronously, before the first await: two presses (or key repeat)
      // must not spawn two update processes.
      if (updatingNow) {
        return
      }

      updatingNow = true
      // Only an update this call actually started may clear the button: a
      // flag left by an earlier module means its process may still be running.
      let started = false

      try {
        const current = await read($, reading)

        if (current.isUpdating) {
          return
        }

        const target = updateTarget()

        if (target === null) {
          // The offered version survived a reload while the module's target
          // did not: ask again rather than update a name that may live in
          // several scopes or marketplaces.
          $.ui.toast('Update target not known yet — checking again')
          resetUpdateCheck()
          quietly(checkUpdate($))

          return
        }

        // The button says what it is doing until the CLI answers.
        started = true
        await update($, reading, r => ({ ...r, isUpdating: true }))

        const argv = ['claude', 'plugin', 'update']

        if (target.scope !== null) {
          argv.push('--scope', target.scope)
        }

        argv.push(target.id)

        const result = await $.process.run(argv, { timeoutMs: 120_000 })
        const line = (result.stdout || result.stderr)
          .trim()
          .split(/\r?\n/)
          .filter(part => part.trim() !== '')
          .pop()

        if (result.exitCode === 0) {
          // Clear the button first, then ask the CLI again past the throttle,
          // then ask for the redraw: whichever of these the surface honours,
          // the row stops offering the version it just took.
          await update($, reading, r => ({ ...r, updateVersion: null }))
          resetUpdateCheck()
          quietly(checkUpdate($))
          $.ui.invalidate('ui.render')
        }

        $.ui.toast(result.exitCode === 0
          ? `${line ?? 'Updated'} — run /reload-plugins to apply`
          : `Update failed: ${line ?? `exit ${result.exitCode}`}`)
      } catch (error) {
        $.ui.toast(`Cannot run claude: ${error instanceof Error ? error.message : String(error)}`)
      } finally {
        updatingNow = false

        if (started) {
          try {
            await update($, reading, r => (r.isUpdating ? { ...r, isUpdating: false } : r))
          } catch {
            // The button's state is best-effort.
          }
        }
      }
    }

    const toggleField = async (name: keyof Fields): Promise<void> => {
      const written = await update($, reading, current => {
        const fields: Fields = { ...current.fields }
        fields[name] = !fields[name]

        return { ...current, fields }
      })
      // The other sessions read this back on their own clock.
      quietly(saveFields($, written.fields))
    }

    // The menu edits one model's rates at a time. A response sets the model it
    // saw; the ⟳ button walks the models this session has answered over. A
    // draft typed for one model stays out of sight while another is shown.
    const cycleModel = async (): Promise<void> => {
      const current = await read($, reading)
      const models = Object.keys(current.usage)

      if (current.model !== null && !models.includes(current.model)) {
        models.unshift(current.model)
      }

      if (models.length === 0) {
        $.ui.toast('No model yet — send a message first')

        return
      }

      const at = current.model === null ? -1 : models.indexOf(current.model)
      const chosen = models[(at + 1) % models.length] ?? null

      await update($, reading, currentRow => ({ ...currentRow, model: chosen }))
    }

    // A rate typed here becomes this session's row for that model at once, and
    // the other sessions pick it up from the store.
    const submitRate = async (name: keyof Rates, text: string): Promise<void> => {
      const trimmed = text.trim()
      const value = Number(trimmed)

      if (trimmed === '' || !Number.isFinite(value) || value < 0) {
        $.ui.toast('Enter a non-negative number (per 1M tokens, in the chosen currency)')

        return
      }

      // The row binds to the model it is showing: the one that answered last,
      // or the session's own before any answer.
      const before = await read($, reading)
      const model = before.model

      if (model === null) {
        $.ui.toast('No model yet — send a message first')

        return
      }

      if (!isModelKey(model)) {
        $.ui.toast('This model id cannot hold a rate')

        return
      }

      // Only the field typed is saved: the other three keep following
      // pricing.json. What was saved before moves into the chosen currency
      // first, so every row in the record is in the unit it now names.
      const stored = withTypedRate(before.rates, model, name, value, before.currency, before.exchangeRate)

      await update($, reading, current => {
        const drafts = { ...current.drafts }

        if (drafts.model === model) {
          delete drafts[name]
        }

        return { ...current, rates: stored, drafts }
      })
      await ensurePricingFile($, pricingState)
      // Read the shared record again when the write's turn comes: another
      // session may have typed a rate for a different model in between, and
      // that row must survive this one's edit. The merged record also carries
      // the write-time fx, so repricing this row with it is not stale.
      let writeFx = before.exchangeRate
      const shared = await mergeRates($, (current, fromRecord, exchangeRate) => {
        if (exchangeRate !== null) {
          writeFx = exchangeRate
        }

        return withTypedRate(
          // A saved record wins when it has rates (another session's edit may be
          // newer). A null in a saved record means those rates were cleared, so
          // it must not resurrect this row's older copy. Only a store with no
          // record yet falls back to the row.
          fromRecord ? current : (current ?? before.rates),
          model,
          name,
          value,
          before.currency,
          writeFx,
        )
      })

      if (shared !== null && (!sameRates(stored, shared) || writeFx !== before.exchangeRate)) {
        await update($, reading, current => ({
          ...current,
          rates: shared,
          exchangeRate: current.exchangeRate === before.exchangeRate ? writeFx : current.exchangeRate,
        }))
      }

      // Rebuilds the active table with the row's latest rates, currency and fx
      // and reprices what the row has already counted.
      await refreshPricing($, pricingState)
    }

    // Every keystroke lands here, so a redraw from the streaming turn cannot
    // wipe what is being typed before Enter submits it. The draft is tied to
    // the model it was typed for: a response on another model shows that
    // model's rate instead, and Enter saves what the field shows.
    const setDraft = async (name: keyof Rates, text: string): Promise<void> => {
      await update($, reading, current => withRateDraft(current, name, text))
    }

    const setCurrency = async (value: 'usd' | 'cny'): Promise<void> => {
      await update($, reading, current => withCurrency(current, value))
      quietly(saveCurrency($, value))
      await ensurePricingFile($, pricingState)
      // The file's rows and the menu's move with the symbol, so the counts are
      // priced again at once; the ledger needs no reprice, the renderer
      // converts it.
      await refreshPricing($, pricingState)
    }

    const setFxDraft = async (text: string): Promise<void> => {
      await update($, reading, current => ({ ...current, drafts: { ...current.drafts, fx: text } }))
    }

    const submitFx = async (text: string): Promise<void> => {
      const trimmed = text.trim()
      const value = Number(trimmed)

      if (trimmed === '' || !Number.isFinite(value) || value <= 0) {
        $.ui.toast('Enter a positive number for the exchange rate')

        return
      }

      await update($, reading, current => {
        const drafts = { ...current.drafts }
        delete drafts.fx

        return { ...current, exchangeRate: value, drafts }
      })
      quietly(saveExchangeRate($, value))
      await ensurePricingFile($, pricingState)
      // The rows in the other unit are converted at the new rate; reprice now.
      await refreshPricing($, pricingState)
    }

    // Drop every rate typed in the band: pricing.json takes over again, or the
    // engine's ledger when the file has none. The other sessions follow from
    // the store on their own clock.
    const resetRates = async (): Promise<void> => {
      await clearRates($)
      await update($, reading, current => ({ ...current, rates: null, drafts: {} }))
      // The file may have changed since the last turn; take its current table
      // and price whatever it (or the ledger) now says.
      const file = await withinMs($, loadPricing($), IO_TIMEOUT_MS)

      if (file !== undefined) {
        pricingState.file = file
        pricingState.fileLoaded = true
      }

      await refreshPricing($, pricingState)
      quietly(persistReading($))
    }

    const toggleMenu = async (): Promise<void> => {
      const nextRow = await update($, reading, current => ({ ...current, isMenuOpen: !current.isMenuOpen }))

      if (nextRow.isMenuOpen && !pricingState.fileLoaded) {
        await ensurePricingFile($, pricingState)

        if (pricingState.file !== null) {
          $.ui.invalidate('ui.render')
        }
      }
    }

    return renderBand({
      ui: $.ui.resolve(e),
      row,
      // The effective table is only needed by the menu; a closed band does not
      // convert a whole pricing file on every streaming redraw.
      effective: row.isMenuOpen
        ? withRates(pricingState.file, row.rates, row.currency, row.exchangeRate)
        : null,
      bodyColumns: typeof e.props.bodyColumns === 'number' ? e.props.bodyColumns : 80,
      maxRows: typeof e.props.maxRows === 'number' ? e.props.maxRows : 8,
      actions: {
        toggleMenu: () => quietly(toggleMenu()),
        toggleField: name => quietly(toggleField(name)),
        cycleModel: () => quietly(cycleModel()),
        submitRate: (name, text) => quietly(submitRate(name, text)),
        draftRate: (name, text) => quietly(setDraft(name, text)),
        setCurrency: value => quietly(setCurrency(value)),
        draftFx: text => quietly(setFxDraft(text)),
        submitFx: text => quietly(submitFx(text)),
        resetRates: () => quietly(resetRates()),
        update: () => quietly(runUpdate()),
      },
    })
  })
}
