# builtin/loop

Fork-only port of Claude Code's `/loop`: recurring (fixed-interval) and self-paced (dynamic) prompts inside one session. A loop re-delivers a prompt or a loop-file sentinel on a cadence; a dynamic loop picks its own next delay through the `schedule_wakeup` tool.

## FILES

- `index.ts`: extension entry (timers, store wiring, tick dispatch, lifecycle).
- `scheduler.ts`: the state machine (arm, fire, settle, pause, resume, stop, suspend, restore).
- `store.ts`: the persisted sidecar.
- `command.ts`, `command-registration.ts`, `parse.ts`: `/loop` and its argument grammar.
- `tools.ts`: `schedule_wakeup`.
- `cron-planner.ts`, `tick-prompt.ts`, `loopfile.ts`: interval normalization, sentinel expansion, loop-file resolution.
- `status.ts`: status text and its 1-second ticker.
- `session-hold.ts`: whether the session is held or stopped by the user.
- `types.ts`: the single home for types. Other modules re-export instead of redeclaring.

## PURITY SEAM

`scheduler.ts`, `parse.ts`, `cron-planner.ts` and `tick-prompt.ts` are pure. The scheduler never calls `Date.now` or `setTimeout`: `index.ts` injects a `LoopClock` and a `LoopTimerPort` that owns one armed timeout per loop. `loopfile.ts` takes its filesystem from the caller. Keep it that way so every scheduling invariant stays testable with a fake clock and no real waiting.

## PERSISTENCE

- State is one versioned sidecar file per session, written through the shared `core/session-sidecar-store.ts`, which `terminal/terminal-manifest.ts` also uses. Fix a persistence bug there; keep loop parsing and error relabeling in `store.ts`.
- It fails closed: unparseable or wrong-version state returns a typed error and arms nothing. Never reset it silently.
- Session entries are deliberately not the authoritative store, because the latest entry can come from an abandoned branch. The `loop-tick` entry is only for attribution and folding quiet ticks.

## SCHEDULING INVARIANTS

- At most one tick per loop is queued or running. A fire that lands meanwhile sets `coalescedFirePending`, and the next due time is always computed from now, so missed occurrences collapse into one catch-up tick.
- At most `MAX_ACTIVE_LOOPS` loops are active per session. A further creation returns a typed rejection and leaves existing loops armed.
- Each loop has a dispatched-tick budget (`DEFAULT_MAX_TICKS`, `SENPI_LOOP_MAX_TICKS`), so a forgotten fast loop cannot spend without bound.
- A loop expires 7 days after `createdAt`. This is checked at arm, fire, re-entry and restore, and a new wakeup never extends it.
- Keepalive applies to dynamic loops only. The first iteration that ends without `schedule_wakeup` arms a fallback wakeup (`SENPI_LOOP_KEEPALIVE_SECONDS`); the second in a row ends the loop.
- Keepalive is never charged for an ordinary user turn or for a tick steered into a turn the loop did not start.
- Aborting a loop's iteration pauses that loop. Under a user Stop the loop is not paused, because the session holds later ticks itself.
- A provider or turn error is never terminal for a loop.

## TICK DELIVERY

- Ticks go through `sendUserMessage` with `expandPromptTemplates: true`, so a slash payload reaches the real command.
- A busy session gets the tick as a steer, which lands in the running turn and also detaches a foreground `eval` cell. An extension slash command cannot be queued, so it waits for `agent_settled`.
- Sentinel payloads deliver the full instruction block once as an anchor, then a short reminder that points back at it, which keeps the cached prefix stable. A changed loop file, or a compaction that dropped the anchor, forces the full block again.
- Verbatim `prompt` payloads are always sent as they are.

## LIFECYCLE

- Shutdown suspends and never terminates, because every shutdown reason leaves the session resumable. `restore` re-arms suspended loops on the next start. There is deliberately no `session_closed` end reason.
- The exception is a graceful close (`closed: true`), which ends the loops as `stopped` so nothing re-arms on reopen (oh-my-openagent#14313).
- A store failure ends the affected loops with `error` and tells the user. A schedule that cannot be persisted must not keep running.

## MODEL SURFACE

- `schedule_wakeup` is the only model-callable tool. It is search-exposed with lazy activation disabled; `index.ts` activates it exactly while a dynamic loop is live, so other sessions never pay for it.
- Its schema is a flat object with no root union, because several provider conversions rebuild schemas from top-level `properties`.
- `delaySeconds` has no schema bounds; the executor clamps out-of-range values instead of rejecting them.
