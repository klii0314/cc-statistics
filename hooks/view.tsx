import type { EngineInterface } from 'claude-code'

import type { Fields, Rates, Reading } from '../types'
import { costOf, ratesFor } from './pricing'
import type { Pricing } from './pricing'
import { count, displayWidth, fitText, formatRate, money, percent, rate, seconds } from './reading'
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
  /** The rows the surface gives the band, so the menu can stay inside them. */
  maxRows: number
  actions: BandActions
}

// What the menu's second row takes besides the model name: the two currency
// buttons, ⟳, the fx field and its label, `reset rates`, the gaps and the
// padding. The name gets what is left, within reason.
const MENU_ROW_COLUMNS = 44
const NAME_ROOM = 24
// A model list that grows without bound would push the rate fields off the
// surface; the busiest few are shown and the rest are counted.
const BY_MODEL_ROWS = 4
// Two spaces separate adjacent readings on a narrow line; packStats,
// lastWidth and renderNarrowLine all share this so packing never drifts from
// what is drawn.
const NARROW_SEP = 2
// Each button adds a cell on either side of its label.
const BUTTON_EDGES = 2

function renderMenu({ ui, row, effective, bodyColumns, maxRows, actions }: BandProps) {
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
  const model = row.model === null ? '—' : fitText(row.model, nameRoom)
  // Below this width the menu stacks its controls rather than squeezing a
  // row that no longer fits.
  const narrow = bodyColumns < 68

  // Rows outside the by-model section: the toggles, currency row and rate
  // fields. Wide packs its toggles on one row and its rates on two; narrow
  // stacks them.
  const fixedRows = narrow ? 8 : 4
  const sectionBudget = maxRows - fixedRows
  // The section needs its label plus at least one model line. When the
  // surface has no room for that, leave the section out rather than drawing
  // past the rows the engine gave the band.
  const showByModel = sectionBudget >= 2
  const modelCap = showByModel
    ? Math.max(1, Math.min(BY_MODEL_ROWS, sectionBudget - 2))
    : 0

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
  // Always keep the model whose rates are being edited visible by replacing
  // the last busy row rather than growing.
  const top = byModel.slice(0, modelCap)
  const selected = !showByModel || row.model === null || top.some(entry => entry.name === row.model)
    ? undefined
    : byModel.find(entry => entry.name === row.model)
  const modelsShown = !showByModel
    ? []
    : selected === undefined
      ? top
      : [...top.slice(0, Math.max(0, modelCap - 1)), selected]
  const modelsHidden = byModel.length - modelsShown.length
  // Reserve one row for `… N more` only when the section has room for it;
  // the visible model rows matter more than the count.
  const showHidden = modelsHidden > 0 && sectionBudget >= modelsShown.length + 2

  const symbol = row.currency === 'cny' ? '¥' : '$'
  // One name column and one token column keep the numbers lined up, even
  // when the model ids and counts have different widths.
  const tokenWidth = Math.max(1, ...modelsShown.map(entry => displayWidth(count(entry.tokens))))
  const tails = modelsShown.map(entry => {
    const token = count(entry.tokens).padEnd(tokenWidth)

    return `  ${token}${entry.cost === null ? '' : `  ${money(entry.cost, symbol)}`}`
  })
  const widestTail = tails.reduce((max, tail) => Math.max(max, displayWidth(tail)), 0)
  const nameColumn = Math.max(8, Math.min(
    Math.max(8, ...modelsShown.map(entry => displayWidth(entry.name))),
    Math.max(8, bodyColumns - 2 - widestTail),
  ))

  const currencies = [
    <Button
      key="cur-usd"
      label={`${row.currency === 'usd' ? '✓' : '·'} $`}
      onPress={() => actions.setCurrency('usd')}
    />,
    <Button
      key="cur-cny"
      label={`${row.currency === 'cny' ? '✓' : '·'} ¥`}
      onPress={() => actions.setCurrency('cny')}
    />,
  ]
  const modelButton = <Button key="model" label="⟳" onPress={actions.cycleModel} />
  const fxLabel = row.currency === 'cny' ? <Text key="fx-label" dimColor>fx</Text> : null
  const fxInput = row.currency === 'cny'
    ? (
      <Input
        key="fx"
        value={row.drafts.fx ?? String(row.exchangeRate)}
        onInput={value => actions.draftFx(value)}
        onSubmit={value => actions.submitFx(value)}
      />
    )
    : null

  const toggleRow = (names: Array<keyof Fields>, key: string) => (
    <Box key={key} gap="xs" paddingX={1}>
      {names.map(name => (
        <Button
          key={`f-${name}`}
          label={`${f[name] ? '✓' : '·'} ${name}`}
          onPress={() => actions.toggleField(name)}
        />
      ))}
    </Box>
  )

  const rateRow = (names: Array<keyof Rates>, key: string) => (
    <Box key={key} gap="xs" paddingX={1}>
      {names.flatMap(name => [
        <Box key={`${name}-label`} width={10}><Text dimColor>{name}</Text></Box>,
        <Input
          key={`rate-${name}`}
          value={rateText(name)}
          onInput={value => actions.draftRate(name, value)}
          onSubmit={value => actions.submitRate(name, value)}
        />,
      ])}
    </Box>
  )

  return (
    <Box flexDirection="column" gap="xs">
      {narrow
        ? [
          toggleRow(['ttft', 'tps', 'tokens'], 'fields-1'),
          toggleRow(['cache', 'turn', 'session'], 'fields-2'),
        ]
        : toggleRow(['ttft', 'tps', 'tokens', 'cache', 'turn', 'session'], 'fields')}
      {narrow
        ? (
          <Box flexDirection="column" gap="xs">
            <Box gap="xs" paddingX={1}>
              {currencies}
              <Text dimColor>
                {`${model} · / 1M tokens`}
              </Text>
              {modelButton}
            </Box>
            <Box gap="xs" paddingX={1}>
              {fxLabel}
              {fxInput}
              <Button key="reset-rates" label="reset" onPress={actions.resetRates} />
            </Box>
          </Box>
        )
        : (
          <Box gap="sm" paddingX={1}>
            {currencies}
            <Text dimColor>
              {`${model} · / 1M tokens`}
            </Text>
            {modelButton}
            {fxLabel}
            {fxInput}
            <Button key="reset-rates" label="reset rates" onPress={actions.resetRates} />
          </Box>
        )}
      {showByModel
        ? (
          <Box flexDirection="column" paddingX={1}>
            <Text dimColor>by model</Text>
            {byModel.length === 0
              ? <Text dimColor>—</Text>
              : modelsShown.map((entry, index) => {
                const name = fitText(entry.name, nameColumn)
                const padded = `${name}${' '.repeat(Math.max(0, nameColumn - displayWidth(name)))}`

                return (
                  <Text key={`m-${entry.name}`} dimColor>
                    {`${padded}${tails[index] ?? ''}`}
                  </Text>
                )
              })}
            {showHidden
              ? <Text dimColor>{`… ${modelsHidden} more`}</Text>
              : null}
          </Box>
        )
        : null}
      {narrow
        ? [
          rateRow(['input'], 'rate-line-input'),
          rateRow(['output'], 'rate-line-output'),
          rateRow(['cacheRead'], 'rate-line-cacheRead'),
          rateRow(['cacheWrite'], 'rate-line-cacheWrite'),
        ]
        : [
          rateRow(['input', 'output'], 'rate-line-1'),
          rateRow(['cacheRead', 'cacheWrite'], 'rate-line-2'),
        ]}
    </Box>
  )
}

/** One reading as the narrow layout packs it. */
export type StatCell = {
  key: string
  label: string
  value: string
  color: string
  /** The columns the label and value take together. */
  width: number
}

/**
 * Packs readings into lines that fit `bodyColumns`, starting every line at
 * `indent`. A reading is never split; one wider than the surface takes its own
 * line. The first line's indent includes the menu button.
 */
export function packStats(cells: StatCell[], bodyColumns: number, indent: number): StatCell[][] {
  const lines: StatCell[][] = []
  let line: StatCell[] = []
  let width = indent

  for (const cell of cells) {
    const add = (line.length === 0 ? 0 : NARROW_SEP) + cell.width

    if (line.length > 0 && width + add > bodyColumns) {
      lines.push(line)
      line = []
      width = indent
    }

    width += (line.length === 0 ? 0 : NARROW_SEP) + cell.width
    line.push(cell)
  }

  if (line.length > 0) {
    lines.push(line)
  }

  return lines
}

/**
 * The band: the readings on one line (or packed into more when they do not
 * fit) and the menu under them when it is open. Nothing here reads or writes
 * state: the row and the actions come in, the tree goes out.
 */
export function renderBand(props: BandProps) {
  const { ui, row, bodyColumns, actions } = props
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

  // A closed menu costs nothing to draw: it is not built at all.
  const menu = row.isMenuOpen ? renderMenu(props) : null

  // Every reading is a label and a value; the wide row shows them all, and
  // the narrow one packs them into lines. Building both from the
  // same list keeps the two layouts from drifting apart.
  const stats: Array<[string, boolean, string, string, string]> = [
    ['ttft', f.ttft, 'TTFT ', ttft, 'claude'],
    ['tps', f.tps, '   TPS ', tps, 'claude'],
    ['tokens', f.tokens, '   tokens ', tokens, 'claude'],
    ['cache', f.cache, '   cache ', cache, 'suggestion'],
    ['turn', f.turn, '   turn ', turn, 'warning'],
    ['session', f.session, '   session ', session, 'success'],
  ]
  // The narrow layout packs the visible readings itself, so a 40-column
  // surface gets short, aligned lines instead of two overfull ones.
  const cells: StatCell[] = stats
    .filter(([, visible]) => visible)
    .map(([key, , label, value, color]) => {
      const text = label.trimStart()

      return { key, label: text, value, color, width: displayWidth(text) + displayWidth(value) }
    })
  // The menu button's rendered pill is wider than its ☰ label; the first
  // reading starts after that pill and two spaces. The continuation lines use
  // the same offset, so they line up under it.
  const iconRoom = displayWidth('☰') + BUTTON_EDGES + 2
  const indent = 1 + iconRoom
  // Use the whole width the surface reports: reserving a column for the
  // right padding pushed a short-reading line's session onto its own line at
  // the 80-column boundary even though it fit.
  const room = Math.max(1, bodyColumns)
  const packed = packStats(cells, room, indent)
  const lines: StatCell[][] = packed.length > 0 ? packed : [[]]
  const actionText = updateLabel === null ? null : (row.isUpdating ? 'updating…' : updateLabel)
  const last = lines[lines.length - 1] ?? []
  const lastWidth = indent + last.reduce((sum, cell, index) => sum + (index === 0 ? 0 : NARROW_SEP) + cell.width, 0)
  const actionWidth = actionText === null ? 1 : displayWidth(actionText) + BUTTON_EDGES
  const actionFits = actionText !== null && lastWidth + 2 + actionWidth <= room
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

  // Wide rows have three spaces between readings and two before the
  // update slot. The first visible reading starts flush with the indent.
  const columns = indent + cells.reduce((sum, cell, index) =>
    sum + (index === 0 ? 0 : 3) + cell.width, 0) + 2 + actionWidth + 1

  if (bodyColumns >= columns) {
    return row.isMenuOpen ? (
      <Box flexDirection="column" gap="sm">
        {line}
        {menu}
      </Box>
    ) : line
  }

  // Each narrow line starts at the same column as the first line's readings:
  // the menu button and its two spaces are replaced by a spacer of the same
  // width below it.
  const renderNarrowLine = (
    lineCells: StatCell[],
    first: boolean,
    withAction: boolean,
    key: string,
  ) => (
    <Box key={key} paddingX={1}>
      {first
        ? <Button key="more" label="☰" dimColor onPress={actions.toggleMenu} />
        : <Text>{' '.repeat(iconRoom)}</Text>}
      {first ? <Text>  </Text> : null}
      {lineCells.flatMap((cell, index) => [
        index === 0 ? null : <Text key={`${cell.key}-sep`}>{' '.repeat(NARROW_SEP)}</Text>,
        <Text key={`${cell.key}-label`} dimColor>{cell.label}</Text>,
        <Text key={`${cell.key}-value`} color={cell.color}>{cell.value}</Text>,
      ])}
      {withAction ? <Text>  </Text> : null}
      {withAction ? action : null}
    </Box>
  )

  const narrow = lines.map((lineCells, index) => renderNarrowLine(
    lineCells,
    index === 0,
    index === lines.length - 1 && actionFits,
    `line-${index}`,
  ))

  if (actionText !== null && !actionFits) {
    narrow.push(
      <Box key="action-line" paddingX={1}>
        <Text>{' '.repeat(iconRoom)}</Text>
        {action}
      </Box>,
    )
  }

  return row.isMenuOpen ? (
    <Box flexDirection="column" gap="sm">
      {narrow}
      {menu}
    </Box>
  ) : (
    <Box flexDirection="column">{narrow}</Box>
  )
}
