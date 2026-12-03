/**
 * What the cc-statistics band draws, for the main loop's latest turn.
 *
 * A reload of the module meets the values an earlier version stored, so the
 * `reading` atom carries a shape tag: bump it whenever this contract changes.
 */
export type Reading = {
  /** Milliseconds from the request leaving to the first streamed token. */
  ttftMs: number | null
  /** Output tokens per second over the latest step's stream. */
  tps: number | null
  /** US dollars this session has cost so far, every model call included. */
  sessionUsd: number | null
  /** US dollars the latest turn has cost so far. */
  turnUsd: number | null
  /** True while a model response of the turn is streaming. */
  isStreaming: boolean
  /** Tokens this session has moved, a row per model id, as the API reported them. */
  usage: UsageTable
  /** Tokens the current turn has moved, a row per model id, reset at its start. */
  turnUsage: UsageTable
  /**
   * How the two costs were priced: `ledger` is the engine's `/cost`, `custom`
   * is the plugin's own rates from `pricing.json` (or its multiplier).
   */
  pricedBy: 'ledger' | 'custom'
  /** US dollars the plugin has priced itself this session (custom rates only). */
  customUsd: number
  /**
   * The newer version the band offers, when one is installed but not taken;
   * null when the installed copy is the one on disk.
   */
  updateVersion: string | null
  /** Which of the six readings the row draws. */
  fields: Fields
  /** True while the menu of readings is open under the row. */
  isMenuOpen: boolean
  /**
   * The rates set from the menu, by model id with a fallback row; null until
   * one is typed, when the engine's ledger (or pricing.json) prices the costs.
   */
  rates: StoredPricing | null
  /** The model the menu's rate fields bind to: the one that last answered. */
  model: string | null
  /**
   * The unit the band shows costs in: `usd` or `cny`. It marks what the
   * plugin priced itself; the engine's ledger is always US dollars.
   */
  currency: 'usd' | 'cny'
  /**
   * Yuan per US dollar: the ledger's dollar figures are multiplied by it when
   * `¥` is chosen and no own rates price them. Unused for custom rates, which
   * are already typed in the chosen currency.
   */
  exchangeRate: number
  /**
   * What has been typed into a rate field but not saved yet, by field: the
   * field keeps it through the redraws a streaming turn brings. `fx` is the
   * exchange-rate field's draft.
   */
  drafts: {
    input?: string
    output?: string
    cacheRead?: string
    cacheWrite?: string
    fx?: string
  }
}

/** US dollars per million tokens, the four a response is billed at. */
export type Rates = {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

/** The rates the menu saved: a row per model, and one for any other model. */
export type StoredPricing = {
  models?: Record<string, Rates>
  fallback?: Rates
}

/** Which readings the row shows; the menu on the left toggles them. */
export type Fields = {
  ttft: boolean
  tps: boolean
  tokens: boolean
  cache: boolean
  turn: boolean
  session: boolean
}

/**
 * One response's token counts, as the API names them: the four kinds a rate
 * row prices.
 */
export type UsageCounts = {
  input_tokens: number
  output_tokens: number
  cache_read_input_tokens: number
  cache_creation_input_tokens: number
}

/** The session's (or turn's) counts, a row per model id that answered. */
export type UsageTable = Record<string, UsageCounts>

/**
 * The session's token counts added up for display: every main-loop request,
 * and each subagent's turn when it ended.
 */
export type Tokens = {
  /** Prompt tokens sent: uncached, cache-written and cache-read together. */
  input: number
  /** Of those `input` tokens, the ones the prompt cache served. */
  cached: number
  /** Tokens the model generated. */
  output: number
}

declare module 'claude-code' {
  interface PluginState {
    'cc-statistics': { reading: Shaped<Reading> }
  }
}
