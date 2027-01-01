# builtin/goal

One persistent goal per thread, ported from standalone `pi-goal`. Registers `create_goal`, `update_goal`, `get_goal`, `/goal` and `/goal-wake`, and re-engages the agent through hidden continuation prompts. It is inert until a goal exists. `changes.md` is the fork tracker.

## FILES

- **Entry**: `index.ts` (lifecycle, accounting, UI), `tool-registration.ts`, `command-registration.ts`, `command.ts`, `goal-wake.ts`, `goal-wake-command.ts`.
- **Domain and persistence**: `types.ts`, `store.ts` (serialized mutations), `persistence.ts` (atomic writes, legacy migration), `goal-file-lock.ts`, `transitions.ts`, `validation.ts`.
- **Admission**: `continuation.ts` (pure verdict, limits, progress fingerprints), `lifecycle-helpers.ts` (delivery and denial handling).
- **Continuation runtime**: `monitor-continuation.ts` (timers, direct-input holds, recovery), `wait-channels.ts` (which channels a wait still has, whether all of them are watched, and what the model has to hear about them), `agent-end-continuation.ts`, `continuation-recovery.ts`, `provider-retry.ts`, `terminal-provider-error.ts`, `direct-input-lifecycle.ts`.
- **Session open and stop**: `session-start-continuation.ts`, `reload-reengagement.ts`, `parked-wait.ts`, `stop-pause.ts`.
- **Prompts and gates**: `prompt.ts`, `todo-gate.ts`, `todo-owed-backstop.ts`.
- **Repeated instructions**: a continuation declares its fixed parts in `details.repeatableText` (`repeatableContinuationText` in `prompt.ts`), and the Claude subscription lane sends them once per request (`core/repeated-text.ts`). The stored message stays whole. The declared name is new in each process and after a change of the objective or the todo list, so that continuation goes out whole.
- **Branch reads**: `branch-facts.ts` answers the latest todo state and the pending deadline stop. Ask it instead of `getBranch()`, which reads the whole branch from the session file (senpi#9607).
- **Turn-end reporting and UI**: `turn-end-liveness.ts`, `ui.ts`, `elapsed-ticker.ts`, `wait-ticker.ts`, `cache-warm.ts`, `renderers.ts`.

## NO BUDGET-DRIVEN BEHAVIOR

This is the deliberate divergence from `pi-goal` and codex. `tokenBudget` is inert metadata that the tools neither set nor interpret, and `tokensUsed` and `timeUsedSeconds` are display-only. Do not add a budget-limited status or a budget-driven transition. Status is `active | paused | blocked | complete`.

## ADMISSION GUARDS

`evaluateGoalContinuation` in `continuation.ts` decides every continuation; its constants and comments hold the exact limits and the measurements behind them.

- It denies on a stopped or inactive goal, a continuation already in flight, repeated output, a run of idle replies, an unanswered question, the no-progress budget, the consecutive cap, a stale signature, or a repeated `length` stop.
- `stale`, `idle` and `awaiting-input` stop the continuation but leave the goal `active` with `continuationStoppedAt` set. The cap, repetition, no-progress, truncation and context-overflow guards block the goal.
- There is no fixed total cap (omo#10280).
- Progress means a new successful tool effect, a todo change or human input. A turn whose tool calls all fail is never progress (senpi#3580), and varied narration is not progress.
- The result-noise mask and the per-tool argument rule are documented next to `VOLATILE_RESULT_TOKEN` and `MUTATING_TOOL_NAMES`.
- Monitor-delayed wakes are exempt from the no-progress budget, because waiting is by design there.
- Repeated toolless turns add a `<goal_stall_check>` prefix to the prompt.
- Accepted input disarms a pending continuation; a clean user turn then arms a visible grace countdown before the goal resumes.

## BLOCKS AND RECOVERY

- **Mechanical blocks** (cap, repetition, no progress, repeated truncation, provider error, context overflow, rejected credentials) clear when the user's next message is accepted. The list is `MECHANICAL_CONTINUATION_BLOCKS` in `continuation-recovery.ts`.
- **Intentional blocks** (a user interrupt, a model-declared `update_goal` block, a provider policy rejection) need an explicit resume.
- **Terminal provider error**: the goal stays `active` and one recovery continuation is staged for `agent_settled`, with backoff on repeats. A terminal 401/403 (#2293) or policy rejection (#1520) blocks on the first hit instead.
- **Terminal system abort**: the goal stays `active` and waits on live monitors, or stages one `systemRecovery` continuation for `agent_settled`, so a late user cancellation still wins.
- **Limit wait** (senpi#4085): a usage or rate-limit refusal, and every exhausted fallback ladder, ran no model work, so its wake spends neither the consecutive cap nor the no-progress budget.
  - Each re-check waits for the stated reset, never less than the provider backoff. An exhausted ladder's wake has no 6-hour cap (senpi#3709).
  - After `GOAL_LIMIT_WAIT_WAKE_LIMIT` re-checks the goal parks, still `active`, until a sign-in, an account block reset or input.

## SESSION OPEN, STOP AND CLOSE

- A trailing run of counted continuations suppresses auto-resume on open until the user sends a message. Limit-refused continuations do not count toward it.
- A run that ended on a provider error resumes its remaining backoff on restart instead of asking again at once (senpi#7449).
- `session_start` with reason `resume` prompts in the TUI when the goal is `paused` or `blocked`. An `active` goal whose process died mid-turn is stopped as interrupted first, so it prompts too, on `startup` as well (senpi#5755).
- RPC never prompts: the goal stays stopped until the client resumes it explicitly.
- A user Stop pauses the goal and releasing it resumes the goal (`stop-pause.ts`). `session_stop` clears the goal; a graceful close leaves it `paused`.

## CONVENTIONS

- `create_goal` fails while an unfinished goal exists. Over a `complete` goal it replaces it and archives the old one to `<threadId>.history.jsonl`. `update_goal` accepts only `complete` (rejected while todo tasks are open) or `blocked` (requires a `reason`).
- Goal tools report failure by throwing.
- The goal file is `<sessionDir>/extensions/goal/<threadId>.json`, or lives under `<agentDir>/extensions/goal/no-session/<cwd hash>/` when the session has no file. Write it only through `store.ts`: mutations need both the in-process queue and the cross-process lock (senpi#2499).
- Over-long objectives are truncated with a marker and the full text is saved to a side file, never rejected.
- The todo-owed backstop is the no-goal mirror: at most `TODO_OWED_CHAIN_LIMIT` nudges per unattended chain, only when nothing else owns the turn end, and never in `print` or `json` mode.
- Tickers require a UI and must stop on their owning lifecycle cleanup.

## TESTS

`packages/coding-agent/test/suite/goal-*.test.ts` plus goal regressions under `test/suite/regressions/`. They use a fake `pi` or the faux-provider harness with temporary stores, never real APIs.
