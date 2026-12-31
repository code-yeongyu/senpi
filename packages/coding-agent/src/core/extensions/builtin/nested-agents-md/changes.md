# changes.md — nested-agents-md (vendored)

Vendored from [`code-yeongyu/pi-nested-agents-md`](https://github.com/code-yeongyu/pi-nested-agents-md) (see `external-versions.json`).

## 2026-12-29 - Skip AGENTS.md files already loaded as session context files (senpi#10038)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/nested-agents-md/index.ts`: record paths and realpaths from `event.systemPromptOptions.contextFiles` on `before_agent_start` (per session, retained across `session_compact`, cleared on `session_shutdown`, skipped when `event.preview === true`) and pass them as `skipPaths` to `injectDirectoryContext`.
- `packages/coding-agent/src/core/extensions/builtin/nested-agents-md/core/inject-directory-context.ts`: accept optional `skipPaths?: ReadonlySet<string>` and skip matching candidates by path or realpath.

### Why

When an embedder supplies nested context files below `cwd` via `agentsFilesOverride`, the builtin appended the same `AGENTS.md` again on `read`, duplicating it in the provider request. The `rules` builtin already deduplicates against `systemPromptOptions.contextFiles`. Covered by `packages/coding-agent/test/suite/regressions/issue-10038-nested-agents-context-dedup.test.ts`.

### Why an extension could not handle it

This builtin owns the read-time injection loop and cache; external code cannot filter which candidates it appends.

### Expected merge conflict zones

- LOW: `before_agent_start` handler in `index.ts` and the `skipPaths` check in `core/inject-directory-context.ts`.

## 2026-10-22 - Inject AGENTS.override.md instead of AGENTS.md (senpi#3948)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/nested-agents-md/core/types.ts`: `DEFAULT_FILE_NAMES` is `["AGENTS.override.md", "AGENTS.md"]`. `findAgentsMdUp` already takes the first existing name per directory, so a directory with an override injects only the override.

### Why

The native context loader loads `AGENTS.override.md` instead of `AGENTS.md` from the same directory. On nested reads this builtin injected the shadowed `AGENTS.md` and never the override. Covered by `packages/coding-agent/test/suite/regressions/issue-3948-agents-override-read-injection.test.ts`.

### Why an extension could not handle it

The file names are a private default of this builtin; another extension cannot change which file it appends to a read result.

### Expected merge conflict zones

- `DEFAULT_FILE_NAMES` in `core/types.ts` on the next re-vendor. Propose upstream in `code-yeongyu/pi-nested-agents-md`.

## 2026-12-05 - Declare the target for nested context on read results (#8087)

### What changed
- `packages/coding-agent/src/core/extensions/builtin/nested-agents-md/index.ts` declares the existing tool-name restriction when registering the hook.

### Why
- Other tools need neither a context nor hook lifecycle events for this handler.

### Why an extension could not handle it
- The builtin owns this registration; external code cannot safely narrow it.

### Expected merge conflict zones
- LOW: the registration of the nested context on read results hook.

## 2026-11-28 - Directory context honours the instruction scope (omo#15455, #7665)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/nested-agents-md/core/find-agents-md-up.ts`, `packages/coding-agent/src/core/extensions/builtin/nested-agents-md/core/inject-directory-context.ts`, `packages/coding-agent/src/core/extensions/builtin/nested-agents-md/index.ts`: an optional `scope` (from `ctx.instructionScope`) stops the walk before the home directory under `agentDirOnly` and after `stopAt`.

### Why

- A read under the home directory from a session rooted above it injected `~/AGENTS.md` as directory context (omo#15455).

### Why an extension could not handle it

- This is the builtin itself.

### Expected merge conflict zones

- LOW: the walk loop in `find-agents-md-up.ts`.

## 2026-09-24 - Pin pi-nested-agents-md 0.1.1, no port needed (senpi#2079)

Compared against tag `v0.1.1`: after the import rewrite, every upstream source file matches senpi except senpi's own adaptations (explicit `InjectionFileReadError.path` field, `event.input.path`, `audience: "model"`, and the `session_compact` `event.accepted` guard, which senpi already carries). Only `external-versions.json` changes.

## Senpi adaptations vs upstream

- Imports rewritten by `scripts/vendor-transform.mjs`: `@earendil-works/pi-coding-agent` symbols -> `../../types.ts`; relative `.js` import suffixes -> `.ts`. (This package already used `@earendil-works/pi-*` upstream, so only the coding-agent symbols and suffixes moved.)
- `core/errors.ts`: `InjectionFileReadError` constructor parameter property (`public readonly path`) -> explicit field + constructor assignment (senpi's root tsconfig is `erasableSyntaxOnly`; parameter properties are disallowed).
- No behavior changes. Registers the `/nested-agents` command and injects nearby `AGENTS.md` on nested reads.

## Conflict zones

Re-vendoring overwrites these files; this is a MANUAL_PACKAGES entry in `scripts/sync-builtin-extensions.mjs` (metadata only, no auto file-sync). Re-apply the parameter-property patch after re-running the transform, then re-check `npm run check`.

## 2026-09-23 — Address nested directory instructions only to the model

### What changed

- `packages/coding-agent/src/core/extensions/builtin/nested-agents-md/index.ts`: mark the existing appended Directory Context text part with `audience: "model"`. Its exact text, the original body part, status/widget updates, and cache behavior are unchanged.

### Why

This separate producer injected the same AGENTS.md body without audience metadata, leaving it visible even when the rules extension's own part was model-only.

### Why an extension could not handle it

This built-in extension owns the appended block. It must declare its audience at the source so downstream renderers do not parse or strip instruction text.

### Expected merge conflict zones

The `textBlock` literal in the tool-result handler and future vendoring of this package. Rule-activation attribution and display-only plumbing are unchanged.
