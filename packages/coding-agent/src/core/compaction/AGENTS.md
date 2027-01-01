# packages/coding-agent/src/core/compaction

Core compaction **mechanics** — token estimation, cut-point selection, summary generation, branch summarization, stream watchdogs. Distinct from `extensions/builtin/compaction/`, which owns compaction **policy** (speculative, circuit breaker, restoration, remote route). Core is what the extension calls; the extension is what decides when.

## FILES

```
compaction/
├── index.ts                  # Selective barrel: branch-summarization, compaction, utils ONLY
├── compaction.ts             # Token estimation, threshold decisions, cut-point selection,
│                             # generateSummary, prepareCompaction
├── compaction-execution.ts   # compact(): runs a preparation (re-exported by compaction.ts)
├── compaction-settings.ts    # DEFAULT_COMPACTION_SETTINGS; ideal-compaction-settings.ts holds its extra switches
├── wire-tokens.ts            # One message's request-sizing estimate: chars/4 plus the CJK correction
├── stuck-overflow.ts         # Detects a turn that context size kept from producing anything usable
├── chunks/                   # Deprecated re-exports; import the chunk log from pi-agent-core
├── branch-summarization.ts   # Branch collection/preparation/generation for forked sessions
├── utils.ts                  # Conversation serialization, file-operation tracking, SUMMARIZATION_SYSTEM_PROMPT
├── overflow-retry.ts         # Summary input bound shared with the builtin: presize, geometric shrink, attempt cap
├── summarization-input-text.ts # A bounded summary input as text, each omitted gap marked in place
├── lifecycle.ts              # Compaction lifecycle state/coordinator (imported directly, not via barrel)
├── stream-watchdog.ts        # Idle + duration watchdogs over provider summary streams
└── warm-anchor.ts            # Warm-anchor validation for speculative results
```

## WHERE TO LOOK

| Task | File |
|---|---|
| Change token estimation or cut-point math | `compaction.ts` |
| Change the summarization system prompt | `utils.ts` (`SUMMARIZATION_SYSTEM_PROMPT`) |
| Change default thresholds | `compaction-settings.ts` (`DEFAULT_COMPACTION_SETTINGS`) |
| Fork/branch summary behavior | `branch-summarization.ts` |
| Detect a stalled summary stream | `stream-watchdog.ts` |
| Serialize conversation for a summary request | `utils.ts` |

## CONVENTIONS

- **The barrel is deliberately selective** (three files). `lifecycle.ts`, `stream-watchdog.ts`, and `warm-anchor.ts` are imported by path from core, the builtin compaction extension and tests. Do not widen `index.ts` into a blanket subtree export.
- **Never cut at a tool result.** Cut-point selection must land on a message boundary that leaves no orphaned tool_use/tool_result pair; `extensions/builtin/tool-pair-guard/` and pi-ai's `repairOrphanedToolResults` (`packages/ai/src/utils/tool-pair-repair.ts`) exist because violations are expensive.
- **A token estimate is a fact about a message** (`../message-facts.ts`): read once per message object. Code that edits a message in place calls `messageEdited` right after; the suite-wide guard in `test/support/message-fact-guard.ts` fails a test whose code does not.
- A defined preparation must never carry empty summarizable content — return undefined instead.
- Adaptive threshold and effective keep-recent-cap updates move together; splitting them desynchronizes admission.
- Provider streams must be returned/consumed under both idle and duration watchdogs; an unwatched stream can hang a turn indefinitely.
- For refusal recovery, pass the same `modelPath` view to selection, hooks, split-turn summaries and file collection. A preview preserves entry IDs and writes nothing. Check both prefix IDs and edits when validating a warm summary. A preview during an open refusal requires the original revision. Commit the removal IDs and tool warning in the checkpoint and stop accepting cancellation once it is written.
- Policy changes ship with policy tests in lock-step (`test/compaction/`, `test/fixtures/compaction/`).

## ANTI-PATTERNS

- Adding policy (when to compact, retry, circuit-break) here instead of in the builtin extension — this directory answers "how", not "whether".
- Pinning summarization prose in tests. The prompt contains deliberate "Do NOT" directives that are machine-consumed prompt contracts; assert parsed structure, not sentences.
- Regenerating summaries without checking `warm-anchor.ts` staleness — a stale warm result applied after context moved silently drops turns.

## NOTES

- Overflow of a normal turn is detected outside this directory: `core/agent-session.ts` calls `isContextOverflow` from `packages/ai/src/utils/overflow.ts`. Only overflow of a summary request is handled here (`compaction-execution.ts`, `overflow-retry.ts`).
