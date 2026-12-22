# packages/ai

`@earendil-works/pi-ai` is the provider-neutral streaming, model, auth, tool-call, image and classifier API used across the monorepo. Its root surface must remain browser-safe. ESM, Node `>=24`.

## WHERE TO LOOK

| Task | Path |
|---|---|
| Core API, message and option types; `Model` shape | `src/types.ts`, `src/model.ts` |
| Entry points, API registry, provider scope | `src/` (own AGENTS.md) |
| Add or change a wire protocol | `src/api/` (own AGENTS.md) |
| Add provider metadata or a factory | `src/providers/` (own AGENTS.md); checklist in `README.md` under "Adding a New Provider" |
| Model runtime: registration, auth, refresh, stream delegation | `src/models.ts`, `src/models-store.ts`, `src/providers/all.ts` |
| Credentials, OAuth, auth resolution | `src/auth/` (own AGENTS.md) |
| Environment credential detection | `src/env-api-keys.ts` |
| Model inventory and generated catalogs | `scripts/` (own AGENTS.md) |
| Cursor catalog grouping, capabilities, variant aliases | `src/cursor/` |
| Text-encoded tool protocols and leaked-call recovery | `src/tool-call-middleware/` (own AGENTS.md) |
| Retry, overflow, cache TTL, schema normalization | `src/utils/` (own AGENTS.md) |
| Product identity sent on outbound requests | `src/wire-identity.ts` |
| Tests and live-test gates | `test/` (own AGENTS.md) |

## INVARIANTS

- Keep root exports browser-safe. Node-only code is published through explicit subpaths in the `package.json` `exports` map.
- `src/compat.ts` is a temporary legacy entry. New code uses `createModels()` and provider factories.
- Dynamic imports are limited to lazy API wrappers, image registration, and the browser-safe credential and OAuth boundaries. Ordinary source uses top-level imports.
- `sideEffects` in `package.json` is non-empty by design: `dist/compat.js`, `dist/images.js` and `dist/providers/images/register-builtins.js` register on import. A new module that registers on import must be added there, or bundlers drop it.
- Never hand-edit generated files: `src/providers/data/`, generated `src/providers/*.models.ts`, `src/models.generated.ts`, `src/api/cursor-agent/gen/agent_pb.ts` and `src/api/devin-agent/gen/cascade_pb.ts`. Regenerate them (see `scripts/AGENTS.md`) and commit intentional catalog changes.
- `build` copies the committed catalog data into `dist` and does not regenerate it.
- Message transforms return new structures; never mutate shared input messages.
- Keep tool definitions, reasoning options, usage, stop reasons, errors and abort behavior consistent across APIs.
- Inspect installed SDK types before changing external request or response shapes.
- Unit tests use `src/providers/faux.ts`. Live APIs require explicit gating and must not be part of default success.

## VALIDATION

- Run the affected Vitest file, then `bun run test` for broad provider changes.
- Import or export changes: run `bun run check:browser-smoke` and `bun run check:entry-graphs` from the repository root. The second enforces a module budget per narrow subpath.
- Runtime changes require root `bun run check` and real CLI QA evidence.
- Read the `changes.md` nearest the code before editing provider or middleware internals.
