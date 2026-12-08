import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Fields, Rates, StoredPricing } from '../types'
import { sameFields } from './fields'
import {
  endConversation,
  generation,
  persistEntry,
  pruneEntries,
  storedEntry,
} from './persistence'
import type { Entry } from './persistence'
import { hasRates, isModelKey, ratesFor, retyped, withRates } from './pricing'
import type { Pricing } from './pricing'
import { loadPricing } from './pricing-file'
import {
  clearRates,
  loadSettings,
  saveCurrency,
  saveExchangeRate,
  saveFields,
  saveRates,
  savedRates,
  sameRates,
  SETTINGS_SYNC_MS,
} from './prefs'
import { EMPTY, priceWith, READING_SHAPE, speedOf, turnDelta } from './reading'
import { checkForUpdate, resetUpdateCheck, updateTargetId } from './update'
import { addUsage, estimateTokens, mergeTables } from './usage'
import { renderBand } from './view'

// How often the row refreshes while a response streams (in chunks, so no
// clock read rides along with every piece). The live estimate weights each
// character by the script it belongs to (usage.ts); the stop chunk's counted
// tokens replace it.
const LIVE_EVERY = 32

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
// The one restore in flight: concurrent callers (session.start, turn.start,
// a response settling) share it, so the stored total is added exactly once.
let restoring: Promise<void> | null = null

async function doRestore(
  $: EngineInterface,
  pricing?: Pricing | null,
  stored?: StoredPricing | null,
): Promise<void> {
  const at = generation()
  let entry: Entry | null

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

  restoreNeeded = false

  if (entry === null) {
    return
  }

  try {
    // The state was empty when this load began, so whatever it holds now is
    // this load's own count: the stored counts go on top of it.
    await update($, reading, row => ({
      ...row,
      usage: mergeTables(row.usage, entry.usage),
      model: entry.model ?? row.model,
    }))

    if (generation() !== at) {
      return
    }

    // With the plugin's own rates in force, the restored counts are priced
    // here, each model at its own row, rather than left on the engine's
    // ledger, which would read as dollars under the chosen symbol.
    const file = pricing !== undefined ? pricing : await loadPricing($)
    const rates = stored !== undefined ? stored : await savedRates($)
    const row = await read($, reading)
    const active = withRates(file, rates, row.currency, row.exchangeRate)

    if (active !== null && hasRates(active)) {
      await update($, reading, current => priceWith(current, active))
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
    restoring = doRestore($, pricing, stored).finally(() => {
      restoring = null
    })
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
  restoreNeeded = Object.keys((await read($, reading)).usage).length === 0
  await restoreReading($, pricing, stored)
}

// What the store should hold for this conversation, read once a restore in
// flight has settled: a response can end before the store was read
// (session.start runs before the transcript is there to name the
// conversation), and the write must carry the old total rather than replace it.
async function entryNow($: EngineInterface): Promise<Entry> {
  await restoreReading($)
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
      pricedBy: 'ledger' as const,
      sessionCost: engineUsd !== null ? engineUsd * multiplier : current.sessionCost,
      turnCost: null,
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
    const settings = await loadSettings($)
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

    await update($, reading, current => ({
      ...current,
      fields,
      rates,
      currency,
      exchangeRate,
    }))
    await refreshPricing($, state)
  } catch {
    // A tick that cannot run leaves the row as it is until the next one.
  }
}

export const register: Register = on => {
  // The session's total when the main loop's current turn began; the module's
  // own, so a reload starts the turn's cost afresh.
  let turnStartUsd: number | null = null
  const pricingState: PricingState = { active: null, file: null }
  const warned = new Set<string>()

  // `$` may be spelled only at the call site, so the helpers answer the line
  // and the hook logs it.
  const unpricedNote = (model: string): string | null => {
    if (warned.has(model)) {
      return null
    }

    warned.add(model)

    return `cc-statistics: no pricing row matches ${model}; its tokens are priced at $0`
  }

  // A model id that cannot be a table's key is not counted at all.
  const usable = (usage: { model: string } | null | undefined): boolean => {
    return usage !== null && usage !== undefined && isModelKey(usage.model)
  }

  const skippedNote = (model: string): string | null => {
    const line = `cc-statistics: ignoring the token counts reported for model id ${model}`

    if (warned.has(line)) {
      return null
    }

    warned.add(line)

    return line
  }

  on('session.start', async ($, e, next) => {
    const result = await next(e)

    // Everything the start needs, read at once: the ledger, the file and what
    // the other sessions saved.
    const [usage, file, settings] = await Promise.all([
      $.session.usage(),
      loadPricing($),
      loadSettings($),
    ])

    turnStartUsd = usage.cost?.usd ?? null
    pricingState.file = file
    const active = withRates(file, settings.rates)
    const isCustom = active !== null && hasRates(active)
    // The plugin starts again on a reload and on a worker respawn, both inside
    // the same session: keep what the row already counted instead of zeroing
    // it, or every reload reads as a reset. A row that is empty here lost its
    // state, and the store's total is waiting for it.
    await restoreOnStart($, file, settings.rates)
    await update($, reading, row => ({
      ...row,
      // The ledger's figure is dollars; with the menu's rates in force the
      // restore has just priced the tokens and must not be overwritten.
      sessionCost: isCustom ? row.sessionCost : (usage.cost?.usd ?? row.sessionCost),
    }))
    // Follow the selection, rates, currency and fx another session saved, in
    // one write, then keep following them.
    const row = await read($, reading)
    const fields = settings.fields ?? row.fields
    const currency = settings.currency ?? row.currency
    const exchangeRate = settings.exchangeRate ?? row.exchangeRate
    // Rows saved before their unit was kept were typed in whatever was chosen
    // at the time: name that unit now, so a later switch converts them.
    let rates = settings.rates

    if (rates !== null && rates.currency === undefined) {
      rates = { ...rates, currency }
      quietly(saveRates($, rates))
    }

    if (!sameFields(row.fields, fields)
      || !sameRates(row.rates, rates)
      || row.currency !== currency
      || row.exchangeRate !== exchangeRate) {
      await update($, reading, current => ({ ...current, fields, rates, currency, exchangeRate }))
    }

    // The shared settings are in force now: price this load's restored counts
    // in their currency rather than the default one.
    await refreshPricing($, pricingState)

    // One timer per session.start: each session follows the others on its own
    // clock.
    $.clock.every(SETTINGS_SYNC_MS, () => {
      quietly(followSettings($, pricingState))
    })

    // Ask behind the turn, not inside it: the answer lands in the row.
    quietly(checkUpdate($))
    quietly(pruneEntries($))

    return result
  })

  // A /clear (or a resume taking the process) starts a fresh session with no
  // `session.start`: what the row showed belonged to the one that ended.
  on('session.end', async ($, e, next) => {
    const result = await next(e)

    if (e.reason === 'clear' || e.reason === 'resume') {
      // A /clear drops the stored total; a resume keeps it for the session
      // that takes over. Either way the next conversation names its own entry.
      await endConversation($, e.reason)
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
    quietly(checkUpdate($))
    // The transcript names the conversation here even when session.start ran
    // before it was there.
    quietly(restoreReading($))
    pricingState.file = await loadPricing($)
    const start = await read($, reading)
    pricingState.active = withRates(pricingState.file, start.rates, start.currency, start.exchangeRate)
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
      sessionCost: turnStartUsd ?? row.sessionCost,
      turnCost: null,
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
            // time, which the stop chunk's counted tokens replace. A burst has
            // no stream to time, so it is rated over the whole request instead.
            const now = await $.clock.now()
            const streamMs = now - firstAt
            const tps = speedOf(estimated, streamMs, now - sentAt)

            if (streamMs >= 400 && tps !== null) {
              await update($, reading, row => ({ ...row, tps, isStreaming: true }))
            }
          }
        }

        if (chunk.kind === 'stop') {
          const stoppedAt = await $.clock.now()
          const reported = chunk.usage
          const usage = usable(reported) ? reported : null

          if (reported !== null && usage === null) {
            const line = skippedNote(reported.model)

            if (line !== null) {
              $.ui.log(line)
            }
          }

          const outputTokens = reported?.output_tokens ?? null
          const streamMs = firstAt === null ? null : stoppedAt - firstAt
          // A reply that arrived in one burst is rated over the whole request:
          // its stream window says nothing about how fast it was generated.
          const tps = speedOf(outputTokens, streamMs, stoppedAt - sentAt)
          const ttftMs = firstAt === null ? null : firstAt - sentAt
          const active = pricingState.active

          if (active !== null && hasRates(active)) {
            // Priced here at the person's own rates, each model at its own row.
            if (usage !== null && ratesFor(active, usage.model) === null) {
              const line = unpricedNote(usage.model)

              if (line !== null) {
                $.ui.log(line)
              }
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
            quietly(persistReading($))
          } else {
            // The engine's ledger, scaled when the file names a multiplier.
            const session = await $.session.usage()
            const engineUsd = session.cost?.usd ?? null
            const multiplier = active !== null ? active.multiplier : 1
            const sessionCost = engineUsd !== null ? engineUsd * multiplier : null
            const delta = turnDelta(engineUsd, turnStartUsd)
            const turnCost = delta !== null ? delta * multiplier : null

            await update($, reading, row => ({
              ...row,
              ttftMs: ttftMs ?? row.ttftMs,
              tps,
              isStreaming: false,
              usage: usage === null ? row.usage : addUsage(row.usage, usage),
              turnUsage: usage === null ? row.turnUsage : addUsage(row.turnUsage, usage),
              model: usage === null ? row.model : usage.model,
              sessionCost: sessionCost ?? row.sessionCost,
              turnCost,
              // A multiplier alone still scales the engine's ledger, which is
              // dollars: the renderer converts it like any ledger figure.
              pricedBy: 'ledger' as const,
            }))
            quietly(persistReading($))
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
      const usage = usable(e.usage) ? e.usage : undefined

      if (e.usage !== undefined && usage === undefined) {
        const line = skippedNote(e.usage.model)

        if (line !== null) {
          $.ui.log(line)
        }
      }

      if (usage !== undefined) {
        if (active !== null && hasRates(active)) {
          if (ratesFor(active, usage.model) === null) {
            const line = unpricedNote(usage.model)

            if (line !== null) {
              $.ui.log(line)
            }
          }

          await update($, reading, row => priceWith({
            ...row,
            usage: addUsage(row.usage, usage),
            turnUsage: addUsage(row.turnUsage, usage),
          }, active))
          quietly(persistReading($))
        } else {
          await update($, reading, row => ({ ...row, usage: addUsage(row.usage, usage) }))
          quietly(persistReading($))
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
    const sessionCost = engineUsd !== null ? engineUsd * multiplier : null
    const delta = turnDelta(engineUsd, turnStartUsd)
    const turnCost = delta !== null ? delta * multiplier : null

    await update($, reading, row => ({
      ...row,
      sessionCost: sessionCost ?? row.sessionCost,
      turnCost,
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

    // The band's one action: pull the installed plugin's next version, then
    // say how it lands. A folder install reads its folder, so this is mostly
    // a no-op there; a marketplace install fetches the new copy. The id names
    // the marketplace the check found the plugin under.
    const runUpdate = async (): Promise<void> => {
      const current = await read($, reading)

      if (current.isUpdating) {
        return
      }

      // The button says what it is doing until the CLI answers.
      await update($, reading, r => ({ ...r, isUpdating: true }))

      try {
        const result = await $.process.run(
          ['claude', 'plugin', 'update', updateTargetId() ?? $.plugin.name],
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
        await update($, reading, r => (r.isUpdating ? { ...r, isUpdating: false } : r))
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
      const entry = retyped(before.rates ?? {}, before.currency, before.exchangeRate)
      const models = { ...(entry.models ?? {}) }
      const stored: StoredPricing = {
        ...entry,
        models: { ...models, [model]: { ...(models[model] ?? {}), [name]: value } },
      }

      await update($, reading, current => {
        const drafts = { ...current.drafts }
        delete drafts[name]

        return { ...current, rates: stored, drafts }
      })
      quietly(saveRates($, stored))
      pricingState.active = withRates(pricingState.file, stored, before.currency, before.exchangeRate)
      const active = pricingState.active

      if (active === null) {
        return
      }

      // The row reprices what it already counted, each model at its own row's
      // rates — the model just edited and every other one alike.
      await update($, reading, current => priceWith(current, active))
    }

    // Every keystroke lands here, so a redraw from the streaming turn cannot
    // wipe what is being typed before Enter submits it. The draft is tied to
    // the model it was typed for: a response on another model shows that
    // model's rate instead, and Enter saves what the field shows.
    const setDraft = async (name: keyof Rates, text: string): Promise<void> => {
      await update($, reading, current => ({
        ...current,
        drafts: { ...current.drafts, [name]: text, model: current.model },
      }))
    }

    const setCurrency = async (value: 'usd' | 'cny'): Promise<void> => {
      await update($, reading, current => ({ ...current, currency: value }))
      quietly(saveCurrency($, value))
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
      pricingState.file = await loadPricing($)
      await refreshPricing($, pricingState)
      quietly(persistReading($))
    }

    return renderBand({
      ui: $.ui.resolve(e),
      row,
      effective: withRates(pricingState.file, row.rates, row.currency, row.exchangeRate),
      bodyColumns: typeof e.props.bodyColumns === 'number' ? e.props.bodyColumns : 80,
      actions: {
        toggleMenu: () => {
          quietly(update($, reading, current => ({ ...current, isMenuOpen: !current.isMenuOpen })))
        },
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
