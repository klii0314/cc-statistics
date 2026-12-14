import type { EngineInterface } from 'claude-code'

import type { Pricing } from './pricing'
import { parsePricing } from './pricing'
import { joinPath, pluginsDirectory, samePath } from './paths'

// The last complaint about pricing.json: the file is read again at every
// turn, so a broken one logs once until its error changes, and a load that
// succeeds (or finds no file) re-arms the warning.
let pricingWarning: string | null = null

// The install copy the migration hint was last written for, so it is logged
// once rather than at every turn. Reading the stable copy clears it.
let installCopyPath: string | null = null

// The last currency name the file got wrong, so a typo warns once rather than
// at every turn. A valid currency (or no file) clears it.
let currencyWarning: string | null = null

const FILE = 'pricing.json'

// A directory beside the plugin cache, not inside a versioned copy: a plugin
// update replaces the install copy, so a file kept there would go with it.
const CONFIG_DIR = 'cc-statistics'

function warnPricing($: EngineInterface, message: string): void {
  if (pricingWarning === message) {
    return
  }

  pricingWarning = message
  $.ui.log(message)
}

/**
 * Where the plugin looks for its file, most durable first: the config
 * directory beside the plugin cache, then the installed copy for installs
 * from older builds. A dev folder has no cache around it, so it gets the
 * copy in the folder alone.
 */
export async function pricingPaths($: EngineInterface): Promise<string[]> {
  const local = joinPath($.plugin.root, FILE)

  try {
    const plugins = await pluginsDirectory($)

    if (plugins !== null) {
      const stable = joinPath(plugins, CONFIG_DIR, FILE)

      if (!samePath(stable, local)) {
        return [stable, local]
      }
    }
  } catch {
    // No usable filesystem around the plugin: the folder it runs from is all
    // that is left to try.
  }

  return [local]
}

// The plugin's own rates, when the person wrote them beside it. Read again at
// every turn's start, so an edit lands on the next turn with no reload.
export async function loadPricing($: EngineInterface): Promise<Pricing | null> {
  const paths = await pricingPaths($)
  let path: string | null = null

  try {
    for (const candidate of paths) {
      if (await $.fs.exists(candidate)) {
        path = candidate
        break
      }
    }
  } catch {
    // No usable filesystem at all: the ledger prices, quietly as before.
    return null
  }

  if (path === null) {
    pricingWarning = null
    installCopyPath = null
    currencyWarning = null

    return null
  }

  const stable = paths.length > 1 ? paths[0] : undefined

  if (stable !== undefined && path === paths[paths.length - 1] && installCopyPath !== path) {
    // The file works, but an update will take it away. Say so once per load,
    // with the path to move it to, rather than failing silently later.
    installCopyPath = path

    try {
      $.ui.log(`cc-statistics: ${path} lives in the installed copy, which a plugin update replaces; move it to ${stable}`)
    } catch {
      // A hint that cannot be logged changes nothing.
    }
  } else if (stable !== undefined && path === stable) {
    installCopyPath = null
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

  const rawCurrency = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
    ? (parsed as { currency?: unknown }).currency
    : undefined
  const named = typeof rawCurrency === 'string' ? rawCurrency.trim() : ''

  if (named !== '' && !/^(usd|cny)$/i.test(named)) {
    const line = `cc-statistics: ${path} names currency "${named}"; only "usd" and "cny" are understood, so it is read as usd`

    if (currencyWarning !== line) {
      currencyWarning = line

      try {
        $.ui.log(line)
      } catch {
        // A complaint that cannot be logged changes nothing.
      }
    }
  } else {
    currencyWarning = null
  }

  pricingWarning = null

  return pricing
}
