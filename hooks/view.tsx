import type { EngineInterface } from 'claude-code'

import type { Fields, Rates, Reading } from '../types'
import { costOf, ratesFor } from './pricing'
import type { Pricing } from './pricing'
import { count, formatRate, money, percent, rate, seconds } from './reading'
import { totalsOf } from './usage'

/** What the band draws with; the engine resolves it for each render. */
export type BandUi = ReturnType<EngineInterface['ui']['resolve']>

/** What the band's buttons and fields do; every one is safe to call and forget. */
export type BandActions = {
  toggleMenu: () => void
  toggleField: (name: keyof Fields) => void
  cycleModel: () => void
  submitRate: (name: keyof Rates, text: string) => void
  draftRate: (name: keyof Rates, text: string) => void
  setCurrency: (currency: 'usd' | 'cny') => void
  draftFx: (text: string) => void
  submitFx: (text: string) => void
  resetRates: () => void
  update: () => void
}

export type BandProps = {
  ui: BandUi
  row: Reading
  /** The rate rows in force for the row's currency. */
  effective: Pricing | null
  /** The columns the band has to draw in. */
  bodyColumns: number
  actions: BandActions
}

// What the menu's second row takes besides the model name: the two currency
// buttons, ⟳, the fx field and its label, `reset rates`, the gaps and the
// padding. The name gets what is left, within reason.
const MENU_ROW_COLUMNS = 44
const NAME_ROOM = 24

function renderMenu({ ui, row, effective, bodyColumns, actions }: BandProps) {
  const { Box, Button, Input, Text } = ui
  const f = row.fields

  // The fields show the rate actually in force for this model, matched the
  // same way the costs are: the menu's own fields over the file's matching
  // row (both converted into the chosen currency), else a fallback. A draft
  // shows only while the model it was typed for is still the one shown.
  const inForce = row.model === null || effective === null ? null : ratesFor(effective, row.model)
  const typedFor = row.drafts.model ?? null
  const rateText = (name: keyof Rates): string => {
    const draft = typedFor === row.model ? row.drafts[name] : undefined

    if (draft !== undefined) {
      return draft
    }

    const value = inForce === null ? undefined : inForce[name]

    return value === undefined ? '' : formatRate(value)
  }

  const nameRoom = Math.max(8, Math.min(NAME_ROOM, bodyColumns - MENU_ROW_COLUMNS))
  const model = row.model === null
    ? '—'
    : row.model.length > nameRoom ? `${row.model.slice(0, nameRoom - 1)}…` : row.model

  // What each model has moved and, when the plugin prices the responses,
  // what it cost. Sorted by tokens so the busiest models read first.
  const byModel = Object.entries(row.usage)
    .map(([name, counts]) => {
      const totals = totalsOf({ [name]: counts })
      const rates = effective === null ? null : ratesFor(effective, name)
      const cost = row.pricedBy !== 'custom' || effective === null || rates === null
        ? null
        : costOf(rates, counts, effective.multiplier)

      return { name, tokens: totals.input + totals.output, cost }
    })
    .sort((a, b) => b.tokens - a.tokens)

  const symbol = row.currency === 'cny' ? '¥' : '$'

  return (
    <Box flexDirection="column" gap="xs">
      <Box gap="xs" paddingX={1}>
        <Button key="f-ttft" label={`${f.ttft ? '✓' : '·'} ttft`} onPress={() => actions.toggleField('ttft')} />
        <Button key="f-tps" label={`${f.tps ? '✓' : '·'} tps`} onPress={() => actions.toggleField('tps')} />
        <Button key="f-tokens" label={`${f.tokens ? '✓' : '·'} tokens`} onPress={() => actions.toggleField('tokens')} />
        <Button key="f-cache" label={`${f.cache ? '✓' : '·'} cache`} onPress={() => actions.toggleField('cache')} />
        <Button key="f-turn" label={`${f.turn ? '✓' : '·'} turn`} onPress={() => actions.toggleField('turn')} />
        <Button key="f-session" label={`${f.session ? '✓' : '·'} session`} onPress={() => actions.toggleField('session')} />
      </Box>
      <Box gap="sm" paddingX={1}>
        <Button
          key="cur-usd"
          label={`${row.currency === 'usd' ? '✓' : '·'} $`}
          onPress={() => actions.setCurrency('usd')}
        />
        <Button
          key="cur-cny"
          label={`${row.currency === 'cny' ? '✓' : '·'} ¥`}
          onPress={() => actions.setCurrency('cny')}
        />
        <Text dimColor>
          {`${model} · / 1M tokens`}
        </Text>
        <Button key="model" label="⟳" onPress={actions.cycleModel} />
        {row.currency === 'cny' ? <Text dimColor>fx</Text> : <Text> </Text>}
        {row.currency === 'cny'
          ? (
            <Input
              key="fx"
              value={row.drafts.fx ?? String(row.exchangeRate)}
              onInput={value => actions.draftFx(value)}
              onSubmit={value => actions.submitFx(value)}
            />
          )
          : <Text> </Text>}
        <Button key="reset-rates" label="reset rates" onPress={actions.resetRates} />
      </Box>
      <Box flexDirection="column" paddingX={1}>
        <Text dimColor>by model</Text>
        {byModel.length === 0
          ? <Text dimColor>—</Text>
          : byModel.map(entry => (
            <Text key={`m-${entry.name}`} dimColor>
              {`${entry.name}  ${count(entry.tokens)}${entry.cost === null ? '' : `  ${money(entry.cost, symbol)}`}`}
            </Text>
          ))}
      </Box>
      <Box gap="xs" paddingX={1}>
        <Box width={12}><Text dimColor>input</Text></Box>
        <Input
          key="rate-input"
          value={rateText('input')}
          onInput={value => actions.draftRate('input', value)}
          onSubmit={value => actions.submitRate('input', value)}
        />
        <Box width={12}><Text dimColor>output</Text></Box>
        <Input
          key="rate-output"
          value={rateText('output')}
          onInput={value => actions.draftRate('output', value)}
          onSubmit={value => actions.submitRate('output', value)}
        />
      </Box>
      <Box gap="xs" paddingX={1}>
        <Box width={12}><Text dimColor>cacheRead</Text></Box>
        <Input
          key="rate-cacheRead"
          value={rateText('cacheRead')}
          onInput={value => actions.draftRate('cacheRead', value)}
          onSubmit={value => actions.submitRate('cacheRead', value)}
        />
        <Box width={12}><Text dimColor>cacheWrite</Text></Box>
        <Input
          key="rate-cacheWrite"
          value={rateText('cacheWrite')}
          onInput={value => actions.draftRate('cacheWrite', value)}
          onSubmit={value => actions.submitRate('cacheWrite', value)}
        />
      </Box>
    </Box>
  )
}

/**
 * The band: the readings on one line (or two when they do not fit) and the
 * menu under them when it is open. Nothing here reads or writes state: the
 * row and the actions come in, the tree goes out.
 */
export function renderBand(props: BandProps) {
  const { ui, row, effective, bodyColumns, actions } = props
  const { Box, Button, Text } = ui
  const f = row.fields
  const ttft = row.ttftMs !== null ? seconds(row.ttftMs) : row.isStreaming ? '…' : '—'
  const tps = row.tps !== null
    ? `${rate(row.tps)} token/s`
    : row.isStreaming ? '…' : '—'
  const totals = totalsOf(row.usage)
  const moved = totals.input + totals.output
  const tokens = moved > 0 ? count(moved) : '—'
  const cache = percent(totals.cached, totals.input)
  // The engine's ledger counts dollars, so under ¥ its figures are converted
  // at the menu's exchange rate; the plugin's own rates were priced in the
  // chosen currency and pass through.
  const symbol = row.currency === 'cny' ? '¥' : '$'
  const fx = row.currency === 'cny' && row.pricedBy === 'ledger' ? row.exchangeRate : 1
  const turn = row.turnCost !== null ? money(row.turnCost * fx, symbol) : '—'
  const session = row.sessionCost !== null ? money(row.sessionCost * fx, symbol) : '—'

  // No newer version, no button: the slot keeps a blank Text so the tree's
  // shape does not change.
  const updateLabel = row.updateVersion === null ? null : `update ${row.updateVersion}`
  const action = updateLabel === null
    ? <Text> </Text>
    : (
      <Button
        key="update"
        label={row.isUpdating ? 'updating…' : updateLabel}
        onPress={actions.update}
      />
    )

  const menu = renderMenu(props)

  // Every reading is a label and a value; the wide row shows them all, and
  // the narrow one splits them across two lines. Building both from the
  // same list keeps the two layouts from drifting apart.
  const stats: Array<[string, boolean, string, string, string]> = [
    ['ttft', f.ttft, 'TTFT ', ttft, 'claude'],
    ['tps', f.tps, '   TPS ', tps, 'claude'],
    ['tokens', f.tokens, '   tokens ', tokens, 'claude'],
    ['cache', f.cache, '   cache ', cache, 'suggestion'],
    ['turn', f.turn, '   turn ', turn, 'warning'],
    ['session', f.session, '   session ', session, 'success'],
  ]
  // A hidden reading draws an empty Text, so the row's shape never changes;
  // the first one that shows starts the line flush, however many before it
  // are hidden.
  const statsOf = (from: number, to: number) => {
    const shown = stats.slice(from, to)
    const first = shown.findIndex(([, visible]) => visible)

    return shown.flatMap(([key, visible, label, value, color], index) => [
      <Text key={`${key}-label`} dimColor>{visible ? (index === first ? label.trimStart() : label) : ''}</Text>,
      <Text key={`${key}-value`} color={color}>{visible ? value : ''}</Text>,
    ])
  }

  // The Texts sit straight in a Box, as the band's own examples draw: a
  // fragment or a wrapper Box is laid out as a column on the desktop
  // surface, so each child is a sibling here.
  const line = (
    <Box paddingX={1}>
      <Button key="more" label="☰" dimColor onPress={actions.toggleMenu} />
      <Text>  </Text>
      {statsOf(0, 6)}
      <Text>  </Text>
      {action}
    </Box>
  )

  // Roughly the columns the wide row takes: the menu button, the two spaces
  // after it, the two before the update slot, the update label itself, the
  // Box's horizontal padding, and each shown label and value. Narrower, the
  // costs move to line two.
  const columns = '☰'.length + 2 + 2 + 2 + (updateLabel?.length ?? 1)
    + stats.reduce((n, [, visible, label, value]) => n + (visible ? label.length + value.length : 0), 0)

  if (bodyColumns >= columns) {
    return row.isMenuOpen ? (
      <Box flexDirection="column" gap="sm">
        {line}
        {menu}
      </Box>
    ) : line
  }

  const first = (
    <Box paddingX={1}>
      <Button key="more" label="☰" dimColor onPress={actions.toggleMenu} />
      <Text>  </Text>
      {statsOf(0, 4)}
    </Box>
  )

  const second = (
    <Box paddingX={1}>
      {statsOf(4, 6)}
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
}
