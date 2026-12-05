import type { EngineInterface } from 'claude-code'

import type { Pricing } from './pricing'
import { parsePricing } from './pricing'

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
export async function loadPricing($: EngineInterface): Promise<Pricing | null> {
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
