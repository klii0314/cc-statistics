# cc-statistics

A band above the prompt that shows how the conversation is doing: time to first token, output speed, tokens moved, cache hit rate and cost.

```
TTFT 1.24s   TPS 52.3 token/s   tokens 1.54M   cache 88.40%   turn $0.0042   session $0.0421
```

**English** · [简体中文](README.zh-CN.md)

## What it shows

| Reading | Meaning |
| --- | --- |
| `TTFT` | From the request leaving to the first token (thinking tokens count). `…` while it waits, `—` before the first response. |
| `TPS` | Output speed in `token/s`. Live while streaming (an estimate refreshed every 32 chunks), corrected at the end of the response with the API's `output_tokens`. A reply that arrives in one burst (a non-streaming fallback, a proxy buffering the events) is rated over the whole request instead. |
| `tokens` | Tokens the session has moved: prompt tokens (uncached + cache-written + cache-read) plus output, summed from each response's usage. Two decimals once it reaches a thousand (`52.11M`); below that the count as it is. |
| `cache` | Cache hit rate: `cache_read_input_tokens ÷ all prompt tokens`, two decimals. |
| `turn` | What the current turn has cost so far. |
| `session` | What the session has cost so far. |

`TTFT` and `TPS` follow the main loop's latest request; `tokens` and `cache` include each subagent turn, and the costs are whole-session figures.

## The menu

The `☰` button on the left opens a panel with the readings, the currency and model, a per-model summary and the rate fields.

**Readings** — six switches (`✓ ttft`, `· tps`, …). A hidden reading draws nothing at all. The choice is global: every session reads it back within a few seconds of a change.

**Currency and model** — `$` or `¥` sets the symbol on `turn` and `session` immediately, and the unit of the rate fields beside it. With `¥`, an `fx` field (yuan per US dollar, default 7.2) converts the engine's ledger figures, `pricing.json`'s rates and the menu's own rates: a rate typed under `$` is remembered as dollars and shown in yuan, and the other way round, so the number you typed keeps its meaning when you switch. The name after them is the model that last answered; press `⟳` to cycle through every model this session has answered over, and the rate fields follow that model. `reset rates` drops every rate typed in the band, so `pricing.json` or the engine's ledger prices again.

**Rates** — four fields (`input`, `output`, `cacheRead`, `cacheWrite`), in the chosen currency per million tokens. Type a value and press Enter to save it.

- The fields show the rate in force, and keep a half-typed value through the redraws a streaming turn brings.
- Switching currencies clears unsaved rate edits and shows the converted saved rates. The exchange rate draft stays in place.
- Only the field you typed is saved. The other three keep following `pricing.json` — its row for that model, another row the model's id contains, or its fallback — so editing one never freezes or zeroes the rest.
- A half-typed value belongs to the model it was typed for. If a response on another model arrives before you press Enter, the field shows that model's rate, and Enter saves what the field shows.
- Saving reprices `turn` and `session` at once from the tokens already counted: each model's tokens at that model's own rates, cache writes at `cacheWrite`.
- A rate is bound to the model shown. Pricing matches each response's `usage.model`: the exact id first, then the longest key the id contains (`sonnet` in `claude-sonnet-5-5-20260101`), then the fallback row.
- Rates, like the switches, live in the plugin's `$.store` and are shared across sessions.

**By model** — one line for each of the busiest models (up to four, within the band's row budget) plus the model whose rates are being edited, with the tokens it moved and, when the plugin's own rates price the responses, its share of the cost; the rest are counted in a `… N more` line. Under the engine's ledger only the tokens are known per model. The busiest model comes first.

**Update** — at the row's right end, `update <version>` appears only when a newer version is installed or published. It runs `claude plugin update <name>@<marketplace>` for the copy the check found, reads `updating…` while it works, and says how it went; press `/reload-plugins` afterwards.

## Install

This repository is a marketplace: `.claude-plugin/marketplace.json` sits beside `plugin.json` and points at the repository root.

From GitHub (Claude Code 2.1.275 or later):

```bash
claude plugin install cc-statistics --marketplace klii0314/cc-statistics
```

In a terminal session you can also type `/plugin install cc-statistics --marketplace klii0314/cc-statistics`; in the desktop app use **+ → Plugins → Add marketplace** and enter `klii0314/cc-statistics`. Choose the user scope so later sessions load it too.

Installing from your own fork: replace `klii0314/cc-statistics` with `<your-account>/cc-statistics`.

A cloned folder works as a local marketplace (replace the path):

```bash
claude plugin marketplace add ./cc-statistics
claude plugin install cc-statistics@cc-statistics --scope user
```

A machine holds one marketplace per name, so a pinned folder entry and the GitHub repository of the same name cannot both be configured; remove one before adding the other.

## Updating

A running session loads the copy made when the plugin was installed (`installPath` in `claude plugin list --json`), not the repository. After an edit:

1. Bump `version` in `.claude-plugin/plugin.json`.
2. Refresh the installed copy: `claude plugin update cc-statistics`, or the `update` button in the band.
3. `/reload-plugins` (or restart the app).

A change without a version bump reads as "already at the latest", so the copy is not refreshed and the reload keeps running the old code — the usual "my change did nothing".

The `update` button decides in two ways: a folder install compares the folder's own version with the installed one; a GitHub install has no folder, so the plugin reads `known_marketplaces.json` for the repository and fetches its manifest at the tip. No button appears when the network or the source does not allow that.

## Pricing

**Default** — `turn` and `session` come from the engine's `/cost` ledger: the list price per model, cache reads and writes included. The ledger is US dollars; with `¥` and no rates of your own, the figures are converted at the menu's `fx` rate.

**Rates from the menu** — the four fields described above: they take over for that model, and every figure is then computed from the tokens counted.

**pricing.json** — for a provider that bills its own prices (a relay behind `ANTHROPIC_BASE_URL`, for example), put the file somewhere a plugin update does not replace: `~/.claude/plugins/cc-statistics/pricing.json` (on Windows, `%USERPROFILE%\.claude\plugins\cc-statistics\pricing.json`). When both locations hold a file, this one wins.

A `pricing.json` written in the directory the plugin runs from (`installPath`) still works for installs from older builds; but `claude plugin update` replaces that copy, so the file does not move with it. The plugin notices it once and names the stable location to move it to.

A plugin loaded directly from a folder (a dev load) has no plugin cache above it, so it reads only `<folder>/pricing.json`; the stable path above applies to installed copies.

```json
{
  "currency": "usd",
  "multiplier": 1,
  "models": {
    "claude-sonnet-4-5": { "input": 1, "output": 5, "cacheRead": 0.1, "cacheWrite": 1.25 }
  },
  "fallback": { "input": 1, "output": 5, "cacheRead": 0.1, "cacheWrite": 1.25 }
}
```

- Values are in the file's `currency` per million tokens — `"usd"` when it does not say, or `"cny"` — and the band converts them into the chosen `$`/`¥` at the menu's `fx` rate. `cacheWrite` covers both cache lifetimes.
- A model is matched by exact id, then by the longest key the id contains, then by `fallback`; an unmatched model is priced at zero, with one log line.
- `multiplier` scales every figure, including a rate typed in the menu. With only a multiplier, the engine's ledger is scaled instead.
- Counts follow Anthropic's usage shape: `input_tokens` excludes the cache-read and cache-write counts. A relay that reports prompt tokens inclusive of the cached part will double-count input and lower the displayed cache rate.
- The file is read at the start of every turn, so an edit lands on the next turn; one left in `installPath` keeps working and is pointed at the stable location once.
- `pricing.example.json` is a shape to copy, not real prices.

## Persistence and scope

`tokens`, `cache` and custom costs start with the first response the plugin sees. The plugin saves the counts and the selected model in `$.store`. A new chat starts at zero. `/clear` deletes that chat's record.

Chats in the same directory can start with identical text. The plugin distinguishes them by the first user message's UUID, even if a copied transcript gets a new session ID. When the engine omits the UUID, the plugin uses the session ID. If that ID also changes, the old totals may be unavailable.

When resuming a chat that already has a reply, the plugin can migrate a single older record matching the directory and opening message. **If several old records match, the plugin leaves them untouched and counts new replies separately.** Those records lack the identifiers needed to tell them apart.

The store keeps digests of the opening text and identifier. A short message may still be guessed from its hash. Session startup removes entries untouched for 30 days, at most once a day per session.

The bookkeeping belongs to the conversation the process is running: the plugin assumes one conversation at a time per process.

`session` cost comes from the engine and resets with the session.

## Where it draws

The band is drawn by Claude Code directly above the message box, on the desktop, terminal and mobile surfaces. There is no plugin slot at the very top of the window. When the shown readings do not fit the width, they pack into as many lines as the surface needs, each aligned under the first reading; on a narrow surface the menu stacks its toggles, currency row and rate fields instead of squeezing them into one row.

## Development

```bash
claude plugin validate --strict .
```

`--strict` fails on the type errors the validator finds in the hook and its tests, so this is the type check too.

```bash
claude plugin test .
```

## Changelog

See [CHANGELOG.md](CHANGELOG.md).
