# builtin/permission-system

Port of opencode's permission flow. Policy comes from presets and rules in the CLI, global settings and project settings, plus remembered "Allow always" answers. The default preset is `full-access`. The stored approval line format is a contract: changing it requires a migration.

## WHERE TO LOOK

| Task | File |
|---|---|
| Event wiring, prompting, persisting answers | `index.ts` |
| Preset rules, unknown actions, narrow-only project rules | `config.ts` |
| Layer order and project trust | `settings.ts` |
| Final decision for one target (deny, approval, preset) | `decide-target.ts`, called from `service.ts` |
| Rule matching | `evaluate.ts`, `wildcard.ts` |
| What a tool call asks for | `parsers.ts`, `read-permission.ts` |
| Bash analysis and prefixes | `bash-command-segments.ts`, `arity.ts` |
| Paths outside the working directory | `external-dir.ts`, `external-spellings.ts`, `external-pattern.ts` |
| Matching a file through any alias | `path-identity*.ts`, `path-facts.ts`, `mount-table.ts` |
| The `auto` preset's allowlist | `auto-policy.ts` and the other `auto-*.ts` files |
| Bookkeeping tools that skip the check | `internal-tools.ts` |
| Approvals store | `storage.ts` |
| No one to ask | `non-interactive.ts` |
| Calls made by other tools | `dispatch-policy.ts`, `dispatch.ts` |

## DECISION ORDER

Static rules are concatenated in this order and the last match wins:

1. The default preset, `full-access`.
2. Global preset, then global rules (`<agentDir>/settings.json`).
3. Project preset, then project rules (`.senpi/settings.json`).
4. CLI preset (`--permission-preset`), then CLI rules (`--permission tool=action` or `tool:pattern=action`).

These rules then apply on top:

- When the user's own rules resolve to a deny, it is final: no preset or remembered approval overrides it.
- A remembered "Allow always" can turn an ask into an allow.
- An untrusted project may only narrow: its wider preset and its `allow` rules are ignored, and its `ask` and `deny` rules apply only where they are stricter (senpi#8324, senpi#8333).
- Full access answers asks with allow only when the person chose it (CLI, global settings or the default), not when a project's settings name it (senpi#6918).
- Under `auto`, the preset's decision and the user's rules are evaluated apart and the stricter wins, so no rule widens the preset.
- An action other than `allow`, `ask` or `deny` in settings becomes `ask`. A failure to load the rules refuses every call.
- No match means ask. With no UI, an opener that refuses approvals, or an absent designated answerer, an ask becomes a refusal with a reason.

Presets other than `full-access` start with `*=ask` so they mask lower-precedence wildcard allows. Keep that reset rule when adding a preset.

## APPROVALS STORE

- Approvals live in `<agentDir>/permissions/approved/<project-hash>.jsonl`, outside the workspace, one JSON rule per line. They are appended when the user answers, and at shutdown if that write failed.
- Loading accepts only `allow` lines with a concrete permission and the user-answer source marker, and never follows a symlink at the store path. The agent's own tools are always denied access to the store.
- The legacy `<projectDir>/.senpi/permissions-approved.jsonl` is imported once, and only when the person trusts the project. A store that took it in carries a `.migrated` marker and counts only while the person trusts the project; until then an "Always" answer counts for its session.

## EVAL CELLS (senpi#3210)

- An `eval` call is one `eval` request with pattern `*`. Approving it approves running the cell's code with this process's rights: plain Node or Bun side effects inside the cell (`fs`, `child_process`, `Bun.*`, network) do not reach the permission system.
- An "always" answer on `eval` therefore allows arbitrary code from then on.
- Calls a cell makes through `tool.*` go through the dispatch authorizer and get their own decision, as if the model had called them directly.
- A tool-owned `permissionParser` never downgrades the class: `permissionRequestsFor` adds the `eval` request to any `eval` call whose own requests omit it. It matches the exact name `eval`; a differently named tool that runs arbitrary code needs the same guard.
- Invariant, pinned by `test/permission/eval-preset-floor.test.ts`: under every preset `eval` is at least as strict as the strictest of `bash`, `edit` and `write`, and it is `allow` only when every permission is allowed.
- `decideAuto` never approves `eval`. Any reviewer layered on `auto` must decline it, or review only the nested `tool.*` calls, never approve a cell wholesale.
- Do not assume deny rules hold inside a cell. `cell-decision.ts` can decide single cell operations and the codemode kernels can enforce them, but no production code connects the two: kernels enforce only when given `permissions`, and only tests pass it (`cell-decision.md`, senpi#4309).

## BASH COMMANDS

- A `bash` call (also `bash_input` and a command `monitor`) is decided on every simple command it runs. `analyzeBashCommand` splits operators, subshells, substitutions and here-documents and unwraps wrappers such as `env`, `sudo`, `xargs`, `sh -c` and `find -exec`.
- The request has one arity-prefix pattern per command. All must be allowed, and any deny refuses the call. Never decide a bash call on its first word alone.
- An unparseable command becomes the target `(unparsed) <command>`, which only a `*` rule can decide. Its plain words are still checked against deny rules.
- Pinned by `test/permission/bash-command-segments.test.ts`.

## CONVENTIONS

- Register a parser in `parsers.ts` for every new tool that changes files. The fallback asks under the tool's own name, so `edit` rules and the outside-directory check would not apply.
- A parser must classify the exact path the tool will open, not the raw argument, or a spelling the tool normalizes slips past the check (senpi#4311, senpi#4316).
- `apply_patch` produces one `edit` request per file in the patch body.
- Do not call blocking filesystem functions while deciding. Read path facts through `path-facts.ts`: a wedged automount would otherwise freeze the host (senpi#4565).
- `path-identity.ts` has kernel twins in `packages/senpi-codemode/src/kernels/`: `shared/path-identity.mjs` and `py/path_identity.py`. Change all three together and bump `PATH_IDENTITY_VERSION` in each.
- The prompt must show the same action the parser asked approval for.
- `events.ts` publishes `permission_asked` and `permission_replied` for other extensions.

Tests: `packages/coding-agent/test/permission/`.
