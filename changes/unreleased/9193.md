<!-- changes-log: packages/senpi-codemode/changes.md -->
## 2026-12-20 - Require a complete standalone binding transport

### What changed

- `packages/senpi-codemode/src/extension/kernel-preludes.ts` checks for both listing and dispatch before exposing standalone globals. `packages/senpi-codemode/src/index.ts` uses the same check to start the binding session.

### Why

- A metadata-only host advertised and installed globals it could not dispatch.

### Why an extension could not handle it

- Codemode controls both the prompt and the kernel bootstrap for all extensions.

### Expected merge conflict zones

- Binding session creation in `packages/senpi-codemode/src/index.ts` and registry projection in `packages/senpi-codemode/src/extension/kernel-preludes.ts`.

<!-- changes-log: packages/senpi-codemode/CHANGELOG.md -->
### Fixed

- Omit standalone eval globals and their prompt documentation when the host lacks binding dispatch.
