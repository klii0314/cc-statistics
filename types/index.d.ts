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
  /**
   * What this session has cost so far, every model call included, in the unit
   * `pricedBy` names: the ledger's figure is US dollars (the renderer converts
   * it with the exchange rate under `¥`); the plugin's own rates are already
   * in the chosen currency.
   */
  sessionCost: number | null
  /** What the latest turn has cost so far, in the same unit as `sessionCost`. */
  turnCost: number | null
  /** True while a model response of the turn is streaming. */
  isStreaming: boolean
  /** Tokens this session has moved, a row per model id, as the API reported them. */
  usage: UsageTable
  /** Tokens the current turn has moved, a row per model id, reset at its start. */
  turnUsage: UsageTable
  /**
   * Where the two costs came from: `ledger` is the engine's `/cost` (with any
   * multiplier `pricing.json` names), always US dollars; `custom` is priced
   * from rate rows — the file's (converted into the chosen currency) and the
   * menu's (converted from the unit they were typed in).
   */
  pricedBy: 'ledger' | 'custom'
  /**
   * The newer version the band offers, when one is installed but not taken;
   * null when the installed copy is the one on disk.
   */
  updateVersion: string | null
  /** True while `claude plugin update` runs from the band's button. */
  isUpdating: boolean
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
   * `¥` is chosen and no own rates price them, and the file's and the menu's
   * rows are converted with it when they are in the other unit.
   */
  exchangeRate: number
  /**
   * What has been typed into a rate field but not saved yet, by field: the
   * field keeps it through the redraws a streaming turn brings. `fx` is the
   * exchange-rate field's draft.
   */
  drafts: {
    /**
     * The model the four rate drafts were typed for. They are drawn only while
     * it is still the model shown, so a response on another model cannot turn
     * a half-typed rate into that model's rate.
     */
    model?: string | null
    input?: string
    output?: string
    cacheRead?: string
    cacheWrite?: string
    fx?: string
  }
}

/**
 * The four rates a response is billed at, per million tokens, in the currency
 * of the record that holds them: a `pricing.json` row uses the file's
 * `currency`, and a rate typed in the menu uses the unit it was typed in.
 */
export type Rates = {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

/**
 * What the menu saved: the fields typed for a model, and for any model no row
 * names. A field that was never typed is absent and keeps following
 * `pricing.json`.
 */
export type StoredPricing = {
  models?: Record<string, Partial<Rates>>
  fallback?: Partial<Rates>
  /**
   * The unit the rows were typed in. Absent means the unit that was chosen
   * when they were typed, which is how they were read before this was kept.
   */
  currency?: 'usd' | 'cny'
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
