# builtin/compaction

senpi's compaction policy: when to compact, what survives, and how failures degrade. The mechanics live in `core/compaction/`. Change a policy together with its tests. `changes.md` records the reasons.

## WHERE TO LOOK

| Task | File |
|---|---|
| Event wiring and blocking, speculative and idle orchestration | `index.ts` |
| Thresholds, reserve, keep-recent sizing | `policy.ts`, `orchestration.ts`, `speculation-lead.ts` |
| Speculative and blocking summarization | `speculative.ts`, `conversation-summary.ts` (first attempt, on the turn's cached request), `speculative-summary.ts`, `speculative-job.ts`, `warm-candidate.ts` |
| Idle trigger and its bounded retry | `idle.ts`, `idle-retry.ts` |
| Per-request context reduction, no model call | `context-pipeline.ts`, `context-reduction*.ts` |
| Tool-result caps and the emergency prune | `tool-admission.ts`, `tool-truncation.ts`, `emergency-prune.ts` |
| Failure limits | `circuit-breaker.ts`, `summarization-retry.ts`, `transient-failure.ts` |
| Fallback when summarization fails outright | `deterministic-fallback.ts`, `retained-message-safety.ts` |
| Post-compaction quality watch | `degradation-monitor.ts` |
| State that must survive a compaction | `checkpoint-state.ts`, `todo-bridge.ts`, `task-intent.ts`, `restoration-tracker.ts` |
| Summarization prompt and request shape | `prompts.ts`, `summarization-turn-order.ts` |
| OpenAI Responses remote compaction | `openai-remote*.ts` |
| Who compacts on the Claude subscription lane | `lane-policy.ts` |
| Admission on resume and model switch | `model-usability-budget.ts`, `resume-*.ts`, `switch-admission.ts` |

## PIPELINE

1. **`before_agent_start`**: at the hard limit, blocking compaction runs. Over the proactive threshold it also blocks, unless the grace band defers it to a job already in flight. Below the threshold but within the lead, a speculative summary starts in parallel with the turn. During a run, `turn_end` starts it two leads before the hard limit, and core's compaction at that limit uses it although the cut point has moved on.
2. **`context`**: oversized tool results are capped first, whatever the context level. Near the limit, deterministic reductions run, then the emergency prune. Orphaned tool pairs are repaired last.
3. **Provider overflow**: `core/agent-session.ts` detects it and recovers through blocking compaction and a bounded retry.
4. **`agent_end`**: in `tui` and `rpc` modes a summary warms while the session is idle and is applied at once if the session is still idle and every guard still holds. A stale or refused apply keeps the warm summary for the next prompt.
5. **`session_compact`**: checkpoint, todos and file and skill restoration are prepared for the next turn, and the degradation watch opens.

On OpenAI Responses models with remote compaction, summarization routes through `openai-remote.ts`, and below-threshold local warm-ups are skipped because the remote route could not consume them.

## INVARIANTS

- A successful compaction never uses up a budget: `per-turn-cap.ts` only counts. The circuit breaker is what halts automatic compaction after repeated failures, and it never blocks a manual `/compact`.
- Provider-owned compaction is not an ordinary cancellation. When `compactionOwner` is `sdk`, `lane-policy.ts` must preserve the `external-owner` rejection cause and senpi stands down. By default senpi owns the lane.
- A lane that replays into an append-only transcript gets no per-turn reduction or emergency prune, because rewriting an already-sent message diverges the transcript.
- An aborted compaction stands down silently: no circuit-breaker failure, no raw abort error, no rejected-compact event.
- Idle and warm-up continuations must be fenced against retired extension generations. A stale context read becomes an uncaught crash.
- A preview (`event.preview`) never compacts or restores.
- Reuse the snapshot’s branch for remote and speculative summaries. If `requiresSeparateRequest` is set, the live conversation can still contain inputs the summary must omit. Such a job has no reusable warm anchor. Require the exact message revision even if the prefix IDs still match (senpi#10102).
- `session_compact` is the canonical event. Degradation and restoration hang off it.

## CONVENTIONS

- Sub-policies are pure modules with explicit state passed through. Do not add singletons.
- Keep compaction policy out of `core/agent-session.ts`; this extension exists to own it.
- Restoration is on by default and controlled by `restorationEnabled` in the compaction settings. Keep both paths working, and touch the restoration queue only from compaction hooks.
- The per-feature fixtures in `packages/coding-agent/test/fixtures/compaction/` each isolate one subsystem (see their `README.md`). Update the matching fixture with a policy change, and add one when you split a behavior.
- `prompts.ts` changes are covered by `prompt-sections.test.ts` and `append-only-policy.test.ts` in `packages/coding-agent/test/compaction/`.
- Send even small tool results through the shared truncation path; the emergency budget is global.
