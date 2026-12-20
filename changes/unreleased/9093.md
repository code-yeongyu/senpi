<!-- changes-log: packages/senpi-codemode/changes.md -->
## 2026-12-20 - Dispatch standalone bindings from JavaScript and Python

### What changed

- `packages/senpi-codemode/src/index.ts` tracks session and turn lifetimes. `packages/senpi-codemode/src/tool/run-eval-cell.ts` binds the host scope and cancellation signal to a per-run token.
- `packages/senpi-codemode/src/kernels/js/worker-core.js` forwards the originating run's token. `packages/senpi-codemode/src/bridges/reserved-dispatch.ts` routes both kernels through `packages/senpi-codemode/src/bridge/host-call-contract.ts` for name, lifetime, deadline and payload checks.

### Why

- A bootstrap needs to call its registered binding without exposing a tool or letting an old callback borrow another cell's authority.

### Why an extension could not handle it

- Only the kernel bridge can associate calls with their originating run and discard late results after cancellation.

### Expected merge conflict zones

- Session replacement in `index.ts`, cell setup in `run-eval-cell.ts`, and reserved call routing in the worker and host bridges.

<!-- changes-log: packages/senpi-codemode/CHANGELOG.md -->
### Added
- Standalone JavaScript and Python bindings can call the host with `tool.__eval_binding__({name, input})` and `tool["__eval_binding__"](name=name, input=value)` respectively. Calls accept JSON and return JSON (1 MiB) or a validated image (4 MiB encoded), with a 55-second deadline.
