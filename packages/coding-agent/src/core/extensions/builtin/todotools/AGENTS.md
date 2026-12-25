# builtin/todotools

The `todowrite` builtin: the op-based phased `todo` tool ported from oh-my-pi, the `/todo` command and the `todo-sidebar` widget. It has fully diverged from the vendored `pi-todotools`. `changes.md` is the fork tracker.

## FILES

- **Entry**: `index.ts` (in-memory state, session resync, Cursor native-todo mirror, `Task_Management` prompt section), `tools/todo.ts` (schema, `execute`, renderers), `commands.ts` (`/todo`).
- **Call resolution**: `todo-call-*.ts` turn any call shape into one command (`resolveTodoCall`), and `todo-near-match.ts` matches near-miss names. Repair and inference belong here, not in the schema: the registered validator accepts everything so that a malformed call still reaches the resolver.
- **State**: `todo-types.ts`, `todo-storage.ts` (branch readers and parsers), `todo-query.ts`, `todo-ask.ts`. `state.ts` is the barrel other builtins import.
- **Text**: `todo-format.ts`, `prompt.ts`, `markdown.ts`.
- **First turn**: `first-turn.ts`.
- **UI**: `todo-widget.ts`, `todo-widget-component.ts`, `native-todo-mirror.ts`, `session-working.ts`.

## ASK / NOW / NEXT

- Every todo result, success or thrown error, opens with `Ask:`, `Now:` and `Next:` lines before the summary.
- The provider sees a mutating call's compact receipt instead (`details.todoReceipt`, projected by `core/todo-model-result.ts`). The receipt keeps `Ask:` only at a handoff moment: list created, phase closed or all closed. `view` and errors keep the full text (senpi#9355).
- The Ask is captured mechanically, never taken from a model parameter. The branch's first list anchors to its first user message; a later list-creating call (`init`, or `append` into an empty list) is a redirect and anchors to the newest one. Ask-user answer frames are skipped.
- Every other op keeps the existing ask. A compaction restore request newer than both the last list and the last user message brings back its snapshot's ask.

## FIRST-TURN PLAN OPENER

- `shouldArmFirstTurn` arms only on a session's first work request, typed or delivered by session control. It never arms for a preview, a question, an ask-user answer (senpi#2419), or a `print` or `json` run.
- Arming adds the hidden `senpi.todo-first-turn` reminder. Under `force`, requests also name `todo` in `tool_choice` until the first assistant message ends.
- The forced choice is sent only where the model supports it and has not refused one in this process (senpi#2218), the payload has no `tool_choice` of its own, and Anthropic thinking is off.
- An unset `todo.firstTurnPlan` follows `presetFirstTurnPlanDefault` in `../prompt-preset/contract.ts`: `off` for presets that plan after reading, `force` elsewhere.

## CONVENTIONS

- Todo call forms and behavior rules have one home, `TODO_TOOL_DESCRIPTION`. `Task_Management` and `promptSnippet` point at the tool without restating them.
- Presets listed in `presetOwnsTodoRules` state the rules in their own core, so `index.ts` appends no `Task_Management` block after them.
- State persists as `senpi.todo-state` custom entries (schema `v2`: `phases` and an optional `ask`), and the latest entry on the branch wins. Every writer (tool, `/todo`, native mirror) must carry the current ask forward.
- Tool errors are thrown, and the message keeps the header and the full list of remaining items.
- Tasks are keyed by content; there are no generated ids.
- `goal/branch-facts.ts` and `compaction/todo-bridge.ts` read todo state through `state.ts`, and a call that ran in another process is adopted from its `details`. Keep `details.op`, `details.phases` and the entry schema stable.
- The widget is a title line plus at most three tasks around the active one (`TODO_WIDGET_MAX_TASKS`); the title's count stands for the rest.
- While the session is not working the widget draws no active item and its title reads paused; stored state does not change. The answer comes from `../session-liveness/` and is read only where a UI exists.

## TESTS

`packages/coding-agent/test/suite/todo-*.test.ts` and `test/compaction/todo-*.test.ts` (snapshot bridge). `todo-ask-now-next.test.ts` owns the Ask/Now/Next contract, `todo-first-turn.test.ts` the first-turn gate, and `todo-call-resolver-*.test.ts` call resolution. No real providers.
