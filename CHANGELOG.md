# Changelog

## 0.12.1 — 2026-12-08

- TPS no longer reads in the thousands when a reply arrives in one burst —
  the engine's non-streaming fallback, or a proxy buffering the server-sent
  events. A rate too fast for the stream window to be real is taken over the
  whole request instead, and the live estimate follows the same guard.

## 0.12.0 — 2026-12-06

- A chat that has not answered yet no longer adopts the counts of an older
  chat with the same directory and first message; it takes its own slot.
- `/clear` no longer stamps an entry for a chat that never answered, and a
  write or a restore already on its way when `/clear` lands can no longer
  bring the ended chat's counts back.
- Rates typed in the menu remember the unit they were typed in and convert
  with the `$`/`¥` switch and the `fx` rate; only the field typed is saved, so
  the other three keep following `pricing.json`.
- A half-typed rate belongs to the model it was typed for: a response on
  another model shows that model's rate instead, and Enter saves what the
  field shows.
- A load that never saw `session.start` reads the stored counts back instead
  of overwriting them.
- A response whose model id cannot be a table's key is left out of the counts
  and logged once.
- The wide row counts the update button's width, a band with no width to go by
  draws two lines, the first reading that shows starts its line flush, and the
  model name in the menu gives way on a narrow band.
- `session.start` reads what it needs at once; the shared settings live in one
  store record, so a session follows the others with a single read every few
  seconds; pruning runs once a day per session.
- The update button runs `claude plugin update <name>@<marketplace>`, and a
  marketplace's repository name is checked before it goes into a URL.
- Internals: the hook is split into `persistence` (the store) and `view` (the
  band); `customUsd` is gone; the two costs are named `sessionCost` and
  `turnCost`, since they are not always dollars; handlers no longer leave
  unhandled rejections behind.

## 0.11.0 — 2026-12-05

- Cycle the model whose rates the menu edits through every model the session
  has answered over.
- A per-model line in the menu: tokens moved, and each model's share of the
  cost when the plugin's own rates price the responses.
- `pricing.json` may declare its `currency` (`usd` by default, or `cny`); the
  band converts either way using the menu's fx rate.
- The update button reads `updating…` while the CLI runs.

## 0.10.3 — 2026-12-05

- Internal only: the hook module is split into `reading`, `keys`, `prefs`,
  `pricing-file` and `update`; the public types have one definition; the test
  fixtures are shared. Formatting and key helpers gained unit tests.

## 0.10.2 — 2026-12-05

- Persist writes are serialized, so an older snapshot cannot overwrite a
  newer total.
- The update check times out instead of blocking every later check, and keeps
  the last answer; it is throttled by the engine clock.
- Entries from older builds are stamped and pruned; stored openers migrate to
  a digest instead of keeping the first message's text.
- Prototype keys are ignored in pricing and usage tables; a version that
  cannot be parsed is not an update.
- TTFT follows the latest request in a multi-step turn.

## 0.10.1 — 2026-12-05

- `pricing.json`'s dollar rates are converted under `¥`, including files that
  only set a multiplier.
- Editing one menu rate no longer zeroes the other three.
- A stream that throws clears the waiting state.

## 0.10.0 — 2026-12-03

- Per-model rates edited from the band, `$`/`¥` switching with an fx rate, and
  `reset rates`.
- Persisted counts are keyed per conversation, so colliding chats keep their
  own totals; a malformed `pricing.json` warns once.
