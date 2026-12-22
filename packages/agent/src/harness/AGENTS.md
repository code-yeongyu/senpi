# src/harness

Optional harness: durable sessions, lane operation state machine, compaction, skills/prompt templates, built-in tools, and schema-first telemetry. The public entry is `AgentHarness` (`agent-harness.ts`, built by `createAgentHarness` from `runtime/harness.ts`). `packages/agent/src/index.ts` exports it, so harness code stays browser-safe. Node code lives in `env/` (exported through `packages/agent/src/node.ts`), in `pico3/`, and in the lazily imported `utils/read-folders/tree-sitter/`.

## WHERE TO LOOK

| Task | File |
|---|---|
| Public interfaces and re-exports | `agent-harness.ts` (`AgentHarness`, `AgentLane`, `LaneSnapshot`, `SuspendedRun`) |
| Harness/lane implementations, restore on open | `runtime/harness.ts` (`Harness`, `createAgentHarness`), `runtime/lane.ts` (`Lane`), `runtime/restore.ts` (`restoreSession`, `restoreLaneState`) |
| Operation drive loop and its phases | `runtime/drive.ts` (`driveOperation`), `runtime/drive/` (`checkpoint.ts`, `generation.ts`, `tools.ts`, `tool-placement.ts`, `response.ts`, `boundary.ts`, `deferred.ts`, `structural.ts`, `recovery.ts`, `reconcile.ts`, `retry.ts`, `terminal.ts`) |
| Lane snapshot reduction from events | `runtime/reducer.ts` (`reduceLaneSnapshot`) |
| Streaming progress channels, transcript reads | `runtime/progress.ts` (`openFrameProgress`, `openToolProgress`), `runtime/transcript.ts` (`readBoundedContext`, `readLaneQueues`) |
| Assistant streaming and tool execution primitives | `execution/assistant.ts` (`streamHarnessAssistant`), `execution/tools.ts`, `execution/effect-gate.ts` (`createGate`) |
| Hooks, events, config validation | `hooks.ts` (`HookRegistry`), `events.ts` (`HarnessEventBus`), `config.ts` (`validateRetryPolicy`, `validateCompactionSettings`) |
| Telemetry span schemas | `telemetry.ts` (`AI_TELEMETRY_SCHEMA`, `HARNESS_TELEMETRY_SCHEMA`, `startAiSpan`/`startHarnessSpan`) |
| Node process/filesystem environment | `env/nodejs.ts` (`NodeExecutionEnv`), `env/shell-config.ts`, `env/windows-bash.ts`, `env/windows-process-tree.ts` |
| Compaction and branch summaries | `compaction/` (`compaction.ts`, `branch-summarization.ts`; append-only chunk core, log and schema in `chunks/`) |
| Experimental Pico3 kernel | `pico3/` (published only as `./experimental/pico3`, never from the package root) |
| Session persistence | `session/` (own AGENTS.md) |
| Built-in tools | `tools/` (own AGENTS.md) |
| Skills, prompt templates, system prompt | `skills.ts`, `prompt-templates.ts`, `system-prompt.ts` |
| Result/error vocabulary | `result.ts`, `types.ts` (`Result`, `TaggedError`, `matchError`) |
| Output truncation, shell capture | `utils/truncate.ts`, `utils/output-capture.ts`, `utils/shell-output.ts` |
| Structural file reads | `utils/read-folders/` (own README.md) |

## CONVENTIONS

- `packages/agent/docs/harness.md` is the normative implementation spec (entries, values, usage ledger, transactional writes, operation-state recovery); its section 0.9 lists what is specified but not implemented. When code and spec contradict, stop for review; do not improvise a new durable contract.
- Lane operations return expected failures as tagged errors inside `Result` values, never as untyped exceptions. Broken invariants and closed resources on methods without a `Result` channel reject instead (`SessionInvariantError`, `HarnessClosed`).
- Every asynchronous public method takes an explicit trailing `Context`. Do not retain a caller's `Context` or look one up through `AsyncLocalStorage`.
- Telemetry is schema-first: define spans and attributes only in the const schemas in `telemetry.ts`, then run `bun run generate-telemetry-docs` and `bun run check:telemetry-docs` from `packages/agent`. The generated `docs/telemetry-schema.md` must never be edited by hand.
- Harness tools are `AgentHarnessTool` values (`types.ts`): `execute` receives the turn's tool context plus an `AgentHarnessToolInvocation` whose `getMemo`/`setMemo` hold the durable replay memos that make re-running after recovery safe.
- Operation state lives in the `OperationState` union (`session/types.ts`); `runtime/drive.ts` dispatches on `state.at` and each phase module in `runtime/drive/` owns one slice.
- Run harness, session and env tests with `bun run test:harness` from `packages/agent` (`vitest.harness.config.ts`, `test/harness/**`).

## ANTI-PATTERNS

- Weakening the discriminated unions and `never`-typed fields in `agent-harness.ts` and `session/types.ts` that keep invalid results, events and operation states unrepresentable.
- Treating non-zero command exits as thrown execution failures; they are values in the execution result (spawn/timeout/abort are the distinct error cases).
- Truncation that returns partial lines; `utils/truncate.ts` must never split a line (documented bash-tail edge case aside).
