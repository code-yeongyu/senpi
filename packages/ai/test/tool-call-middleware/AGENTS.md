# packages/ai/test/tool-call-middleware

Covers `packages/ai/src/tool-call-middleware`: text-tool protocol parsers, the stream wrapper, and the leaked-call recovery state machine.

## FIXTURE / CASE SPLIT

`invoke-recovery-stream-wrapper.test.ts` and `stream-wrapper.test.ts` call `register*Cases(...)` from `.ts` case modules, which import shared fixtures. Look for the behavior in the case module, not the test file. Editing a fixture module affects many suites.

| Module | Role |
|---|---|
| `invoke-recovery-stream-fixtures.ts` | `TextStreamHarness`, `NativeStreamHarness`, `collectEvents`, `collectIterator`, `nextEvent`, `textFrom`, `createAssistantMessage` |
| `invoke-recovery-scenario-fixtures.ts` | `bashTool`, `ambiguousTools`, `invoke`, `namespacedInvoke`, `terminal`, `toolEvents`, `nativeCall`, `runChunks` |
| `invoke-recovery-*-cases.ts` | `registerInvokeRecovery{ContentExclusion,ContentOrder,Native,NativeLifecycle,SnapshotCancel,TerminalEdge,Termination}Cases` |
| `stream-wrapper-fixtures.ts` | `weatherTool`, `createScriptedProtocol`, `create{TextOnly,Hermes,ErroredMorphXml,Thinking,Scripted}InnerStream` |
| `stream-wrapper-*-cases.ts`, `stream-wrapper-legacy-differential-case.ts` | `registerStreamWrapper{Basic,Error,Finalization}Cases`, `registerStreamWrapper{StopReason,TransportError}Case`, `registerLegacyProjectionDifferentialCase` |
| `invoke-recovery-metadata-fixtures.ts`, `capture-terminal-fixtures.ts` | Message-metadata and capture-record harnesses |
| `truncation-fixtures.ts` | `FIXTURE_TOOLS`, `TRUNCATION_FIXTURES`: one truncation matrix shared by the protocol suites |

## CONVENTIONS

- Per-protocol coverage is split by concern, not bundled: `<proto>-format`, `-parser`, `-stream`, edge/resource, recovery, then `e2e.test.ts` against the faux provider.
- Stream tests feed input at exhaustive and seeded-random chunk boundaries and assert the full event sequence, terminal flush, metadata identity, and content indices, never just the final text.
- Recovery tests drive synthetic `AssistantMessageEventStream` harnesses for both native and text event paths; source ordering and content index preservation are part of the contract.
- Adding a protocol means adding `<name>*.test.ts` here (ADD A PROTOCOL in `packages/ai/src/tool-call-middleware/AGENTS.md`).

## ANTI-PATTERNS

- Never let protocol markup leak into visible text: XTML channel/close markers, function-call wrappers, and prompt-like markup inside parameter values must stay literal unless recognized.
- Recovery fails closed. Unknown/ambiguous tool names, missing closes, schema-coercion failures, fenced code examples, thinking/redacted/provider-native content, invalid content indices, ID collisions, aborts, and transport errors must never become executable calls.
- Terminal lifecycle is exactly-once: no duplicated text finalization, cancellation, upstream cleanup, or native start/delta/end transitions.
- Scan work and retained buffers must stay bounded/linear; nested candidate-close handling and UTF-16 split boundaries are asserted. Do not introduce unbounded rescans.
- `xml` is a deprecated alias for `morph-xml`; keep the compatibility test, write new coverage against the canonical name.

## COMMANDS

```bash
bun run --cwd packages/ai test test/tool-call-middleware
bun run --cwd packages/ai test test/tool-call-middleware/stream-integration.test.ts
```
