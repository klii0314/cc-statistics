# Changelog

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
