# packages/agent

`@earendil-works/pi-agent-core` provides the stateful agent loop, the durable tool-execution contracts behind it, and an optional harness for sessions, compaction, skills, prompts, and execution environments.

## WHERE TO LOOK

| Task | File |
|---|---|
| Turn loop, stream timeouts, Cursor exec bridging | `src/agent-loop.ts` |
| Agent state, prompt queue, subscriptions, abort | `src/agent.ts` |
| Public message, event and tool contracts | `src/types.ts` |
| Terminal-state classification, empty-response recovery | `src/assistant-terminal-state.ts`, `src/empty-assistant-recovery.ts` |
| End of a reply that only produces empty thinking blocks | `src/empty-thinking-run.ts` |
| Tool batch scheduling, execution ledger, remote hands, wakes | `src/execution/` (in-process path starts at `prepared/pipeline-prepared.ts`; `coordinator-plan.ts` orders a batch) |
| Durable store and wake contracts | `src/durable/`, design in `docs/durable-core-adr.md` |
| Transport contract and in-process carrier | `src/transport/` |
| Host conformance registry and suite hash | `src/conformance/`, `scripts/conformance-archive.md` |
| Model egress routing types | `src/egress/types.ts` |
| Harness, sessions, built-in tools, compaction, telemetry | `src/harness/` (own AGENTS.md) |
| Session search contract (interfaces only) | `src/search/index.ts`; design in `docs/harness.md` section 2.8 |
| SQLite session storage | `packages/session-backends/sqlite-node` |
| Bun durable store | `packages/session-backends/sqlite-bun` |

## INVARIANTS

- Keep `AgentMessage` as app state and convert to the AI package `Message` only through `convertToLlm`. Do not store provider-shaped messages as app state.
- Everything reachable from `src/index.ts` stays browser-safe. Node filesystem and process code belongs behind `src/node.ts` or a Node-only subpath.
- `src/agent.ts` and `src/agent-loop.ts` build no batch store. `src/public-entry.ts` wraps them for package consumers and supplies an in-memory `batchStoreFactory`. Code that imports the loop files directly must pass `batchStoreFactory` and `afterToolFreeze`, or a `toolHost`.
- The host-independent loop closure is listed in `src/conformance/loop-core-manifest.ts` and enforced by `test/conformance/loop-core-boundary.test.ts`. Add a new loop module to that list; never add a host implementation or a new external import to get past the test.
- Independent tool calls run concurrently by default; do not make them sequential. A tool with `executionMode: "sequential"` is an exclusive barrier in its batch. `tool_execution_end` follows completion order, but returned `toolResults` stay in assistant source order.
- The active run owns idle-timeout and abort cleanup. Abort produces terminal behavior once; do not emit or settle a run twice.
- Subscribers receive events; messages remain state. Preserve the discriminated streaming event shapes.
- Cursor exec bridging: `execHandlers` and `onToolResult` are installed only when `config.cursorExecHandlers` is set. Assistant `toolCall` blocks stamped `kCursorExecResolved` (`packages/ai/src/utils/block-symbols.ts`) already ran through Cursor's exec channel and are never re-run locally, because that would repeat their side effects. Their buffered `toolResult`s are appended right after the assistant message, including on error and abort paths.
- Local exec work goes through `AssistantMessageEventStream.trackLocalWork`, so the idle watchdog does not abort a stream that is waiting for a tool.
- Check a step-commit failure with `isStepCommitError`, not `instanceof`; two copies of this package can be loaded in one process.
- Keep harness interfaces injectable so tests can use memory storage and fake execution environments.
- Export and document the matching public surface when you add harness behavior.

## VALIDATION

- `bun run test` runs the whole package, `bun run test:harness` runs only `test/harness/**`.
- Narrow subpath exports have a module budget in the root `scripts/check-entry-graphs.mjs`; root `bun run check:entry-graphs` fails when an import widens one.
- Runtime changes also require root `bun run check` and the root QA evidence gate.
- Keep `README.md` and `docs/harness.md` aligned with public changes. Fork-specific source changes are recorded for `src/changes.md`, and package-level ones for `changes.md`, through a change fragment (root AGENTS.md).
