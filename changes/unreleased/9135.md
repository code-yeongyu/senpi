<!-- changes-log: packages/coding-agent/src/core/extensions/changes.md -->
## 2026-12-20 - Expose resource lifetimes to eval bindings

### What changed

- `packages/coding-agent/src/core/extensions/eval-bindings.ts` adds optional lifecycle signals to the host-issued scope. The dispatch signal still governs one call.

### Why

- Bindings need to distinguish work owned by a cell from handles shared across calls and cells in the same turn.

### Why an extension could not handle it

- Extensions consume the public dispatch scope and cannot define the host's lifetime contract.

### Expected merge conflict zones

- LOW: `EvalBindingScope` in `packages/coding-agent/src/core/extensions/eval-bindings.ts`.

<!-- changes-log: packages/senpi-codemode/changes.md -->
## 2026-12-20 - Signal eval binding cleanup and observation invalidation

### What changed

- `packages/senpi-codemode/src/bridge/host-call-contract.ts` provides one-shot signals for cell, turn, kernel, context and session resources. `packages/senpi-codemode/src/tool/run-eval-cell.ts` reports kernel resets and cell outcomes. `packages/senpi-codemode/src/index.ts` forwards turn boundaries, stops, accepted compactions and session shutdown, including child sessions.

### Why

- A completed cell must not keep sending input or prematurely release the turn's handles. A compacted transcript may no longer contain the baseline for a delta.

### Why an extension could not handle it

- Only the eval runtime sees both the submitting cell and its actual kernel outcome, including after detachment.

### Expected merge conflict zones

- Session event handlers in `index.ts`, reset and result handling in `run-eval-cell.ts`, and binding scope construction in `host-call-contract.ts`.

<!-- changes-log: packages/coding-agent/CHANGELOG.md -->
### Added
- Eval binding handlers can use `scope.lifecycle` to associate resources with a cell, turn, kernel, observation context or session.

<!-- changes-log: packages/senpi-codemode/CHANGELOG.md -->
### Added
- JavaScript and Python bindings receive one-shot cleanup signals and can discard cached observations after accepted compaction without losing turn handles.
