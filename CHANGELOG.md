# Changelog

## 0.13.9 — 2026-12-15

- Stream chunks are forwarded before ledger and band bookkeeping, so a slow
  ledger read or state write no longer delays the reply.
- `/clear` and resume keep the offered plugin update instead of hiding it
  until the next throttled check; a failed update check retries after a minute,
  and the CLI process times out before the outer check wait.
- Session startup, turns and `/clear` bound their store, filesystem and ledger
  waits; a write that lands after `/clear` timed out removes itself.
- `turn.complete` has regression coverage for ledger costs and subagent usage,
  including per-model repricing and persistence.
- Narrow menus respect `maxRows` by dropping the by-model section when there is
  no room for its label and rows.
- Display width counts plain symbols such as `✓` as one cell while keeping
  emoji and wide glyphs at two.
- Repricing with custom rates applies even when no usage is counted yet, and
  malformed chunk text or tool input cannot interrupt band bookkeeping.

## 0.13.8 — 2026-12-15

- Shared settings are saved per setting, so two sessions changing different
  menu choices can no longer overwrite each other.
- A settling response is priced with the rate table in force when it lands,
  not the one captured before the stream finished.
- Conversation identity canonicalizes the directory's separators and Windows
  case and the opening message's line endings, so a resume finds the same
  totals.
- A missing or unusable model id is counted under `unknown` rather than
  dropped, and model ids are stripped of control, escape and bidi characters
  before they reach a row key, the band or the log.
- A store lookup that answers `undefined` for a missing key (as the engine
  does) is treated as absent rather than as a conflicting record, so
  restarting Claude Desktop restores the saved token totals and keeps saving
  new responses instead of showing dashes.

## 0.13.7 — 2026-12-14

- Chats in the same directory with identical opening messages now have
  separate totals. Resume and `/clear` identify the chat by its opening
  message UUID, falling back to the session ID if necessary.
- A single matching legacy record is bound to the resumed chat. If several
  records match, the plugin leaves them untouched and counts new replies
  separately.

## 0.13.6 — 2026-12-14

- The band keeps counting and saving response tokens when the engine's cost
  ledger is unavailable.
- Resuming a conversation finds its entry even if an earlier slot expired or
  was cleared. The first turn after `/clear` reserves a fresh slot before the
  answer arrives. A late restore keeps the model that just answered.
- Switching currencies clears unfinished rate edits so they cannot be saved
  in the wrong unit. The exchange rate draft survives.
- A timed-out update check can no longer change the installation targeted by
  the button. GitHub lookups check the repository host and path, and the band
  accounts for both button edges when deciding where to wrap.

## 0.13.5 — 2026-12-09

- Narrow readings use a two-space gap instead of three, and the continuation
  lines account for the menu button's rendered pill, so they line up under the
  first reading. At 78 columns all five shorter readings fit with `turn` on
  the first line, and the waiting-readings line fits all six.

## 0.13.4 — 2026-12-09

- The narrow line uses the full width the surface reports instead of reserving
  a column for the band's right padding. When TTFT and TPS are still dashes,
  all six readings — including `session` — fit on one 80-column line.

## 0.13.3 — 2026-12-09

- The by-model list aligns model names, token counts and costs into columns,
  the currency row no longer leaves blank fx gaps under `$`, and the rate
  labels sit closer to their inputs.

## 0.13.2 — 2026-12-09

- The narrow band packs its readings into as many lines as the width needs,
  each aligned under the first reading. At 40 columns it draws three short
  lines instead of two overfull ones, and the update button gets its own
  aligned line when it does not fit beside the last reading.
- The narrow menu stacks its field toggles, currency/model row and rate fields
  instead of squeezing one row, and uses `reset` instead of `reset rates`.

## 0.13.1 — 2026-12-09

- A later step of a turn now waits with `…` instead of showing the previous
  request's TTFT and TPS until its first token arrives.
- A rate typed in the menu merges against the shared record as it is when the
  write lands, so a rate another session saved for a different model survives.
- A custom-priced session cost no longer survives as a ledger amount when the
  ledger has no figure: under `¥` that amount was converted a second time.
- A stored total that could not be read back is not overwritten by this load's
  counts; the next settled response tries again.
- A model key must be a string, an inherited `Object.prototype` name is not a
  key, and an older save whose model id cannot hold a row folds into `unknown`.
- A conversation whose transcript arrived only after `session.start` still
  restores its stored total instead of overwriting it.
- `/clear` names its stored entry before the engine empties the transcript, so
  it is deleted even when this load never priced the conversation; the menu's
  fields, rates, currency and fx survive a clear or resume.
- A load that never saw `session.start` applies the shared settings at its
  first turn, and a settings read that fails no longer reads as "everything
  cleared".
- Menu rows merge in a stable order, so typing a broad key after an exact one
  no longer zeroes the exact row's untyped fields.
- `pricing.json` reads its currency name regardless of case or spaces and warns
  once when it names a unit it does not know.
- A custom-priced turn keeps a ledger baseline, so resetting the rates mid-turn
  still leaves a turn cost rather than a dash.
- Resetting rates also keeps the ledger baseline when the engine reports no
  cost, and a figure from the menu's rates is never shown as a ledger amount.
- `999,999` tokens show as `1.00M`, and a nonzero cost below `$0.0001` shows as
  `<$0.0001` instead of looking free.
- A closed menu is no longer built or repriced, its by-model list is capped,
  and the width sum accounts for the first shown label's trimmed spaces.
- The update button remembers the install scope and refuses a second press or
  a missing target instead of running a scope-less update.
- Path helpers have Windows and POSIX unit tests; the README explains the
  dev-folder caveat, the multiplier over menu rates, and cache token semantics.
- A typed rate replaces a file row that differs only by case, and same-length
  substring rows resolve the same way whatever order they were typed in.
- A live usage object that omits a cache count adds only the counts it has,
  instead of turning the row into NaN.
- A rate write uses the shared record's current fx and no longer resurrects
  rows another session cleared.
- The by-model list stays within the surface's rows, keeps the model whose
  rates are being edited visible, and truncates by display width.
- The update check prefers the install copy the band runs from, and a second
  press can neither clear a pre-existing updating flag nor spawn a second
  process.
- `/clear` waits for an in-flight restore's slot claim and drops writes that
  start during the ending window, so a late write cannot recreate the entry.
- A response still streaming when `/clear` lands stops its bookkeeping at the
  generation change instead of writing the old chat's counts into the new one.
- `turn.start` bounds its store reads and settles queued settings writes before
  re-reading them, so a slow store cannot hold the first request and a pending
  menu write is not overwritten.
- A timer registration that fails leaves the sync flag unset, so the next
  event retries it.
- `/clear` re-reads the slot after a slow claim settles, so even a new chat's
  entry cannot survive the clear.
- A completion captures its generation before `next` and every row update
  re-checks it when applied; a clear during the handler's awaits cannot write
  the old turn into the new conversation.
- A rate typed after the shared record's fx moved reprices this row from the
  merged record, not the stale local fx.
- The legacy currency stamp and migration no longer refill rates a record
  explicitly cleared.
- TPS ignores a negative or non-numeric `output_tokens` instead of rendering a
  negative or NaN rate.
- Update path comparison treats `/` and `\` (and Windows case) as the same
  path; display width counts BMP symbols and the ☰ glyph in the band width.

## 0.13.0 — 2026-12-09

- `pricing.json` is read from `~/.claude/plugins/cc-statistics/pricing.json`
  first, a location a plugin update does not replace. The install copy still
  works, with one notice naming the stable path to move the file to.
- A `pricing.json` that only sets `multiplier` now scales the session cost from
  the first reading, not only once a response's stop chunk arrives.
- A failed band state read or write can no longer surface as a failed session,
  turn or response: each hook keeps its reading work contained, logs one line
  and lets the reply stream on.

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
