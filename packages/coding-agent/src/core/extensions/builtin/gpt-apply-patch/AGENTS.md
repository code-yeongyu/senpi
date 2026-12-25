# builtin/gpt-apply-patch

Swaps `write` and `edit` for a Codex-style multi-file `apply_patch` tool (add, update, delete, move) on GPT models. Every other model and API keeps the standard edit tools.

## FILES

| File | Role |
|---|---|
| `index.ts` | Re-export barrel: the module's public surface, no logic |
| `extension.ts` | The API and model gate, tool registration, and the edit-tool swap on `session_start` and `model_select` |
| `tool.ts`, `params.ts`, `constants.ts` | Tool definition, argument parsing, grammar and description text |
| `parser.ts`, `streaming-parser.ts` | Codex grammar parser, and the variant tolerant of incomplete blocks used for partial rendering |
| `apply.ts`, `workspace.ts` | Apply a parsed patch; file I/O and path resolution |
| `patch-replace.ts`, `seek-sequence.ts`, `line-endings.ts` | Locate and replace chunks while keeping the source's line endings |
| `recovery.ts` | Partial-failure text and which files the model must reread |
| `preview.ts`, `preview-format.ts`, `streaming-render.ts`, `patch-diff.ts` | Previews and TUI rendering |

To add a file operation, change `types.ts`, `parser.ts`, `streaming-parser.ts` and `apply.ts` together.

## THE GATE

- `getApplyPatchWireMode(model)` returns `freeform` for `openai-responses`, `azure-openai-responses` and `openai-codex-responses`, `json` for `openai-completions`, and `none` otherwise. Every mode also requires a GPT family id.
- The id match in `isGptId()` is boundary-aware, so gateway-prefixed ids such as `openrouter/openai/gpt-5.6-sol` opt in while `xgpt-5.6-proxy` and `deepseek-v3-gptq` stay out (#1891).
- Gate on `model.api` plus that id match, never on a provider allowlist, so custom OpenAI-compatible providers opt in too.
- Other code depends on this call: `ask-user/family.ts` picks its tool family from it, and `prompt-preset/file-operations.ts` names `apply_patch` only when the gate activated it (#1968). Changing the gate changes both.
- The removed edit tools are persisted in a `gpt-apply-patch:edit-tool-swap` entry so that switching models restores exactly what was active.

## CONVENTIONS

- `parser.ts` mirrors the upstream grammar in `openai/codex`. Patch sentinels such as `*** Begin Patch` must match Codex exactly.
- `seek-sequence.ts` tries an exact match, then trailing whitespace, then surrounding whitespace, then normalized Unicode punctuation. Do not loosen it further: looser matching hides model output bugs and applies wrong patches.
- A result with failed file actions is marked as an error even when other actions in the patch succeeded, and it states what was already applied.
- `permission-system` uses this directory's path extraction and resolution to approve each patched file, so the paths it sees must be the paths `apply.ts` writes.
- `preview-format.ts` must keep using `core/tools/diff-render.ts` (`renderToolDiff`), which the `edit` and `write` renders share.

## TESTS

- Suites are `packages/coding-agent/test/suite/gpt-apply-patch-*.test.ts`. For a parse error from real GPT output, add a regression in `gpt-apply-patch-extension.test.ts` unless an existing owner test already fails on the pre-fix code.
- `test/goldens/codex-apply-patch-schema.json` is checked by `test/suite/regressions/codex-apply-patch-schema-parity.test.ts`. Re-extract it from the repository root with `bun scripts/extract-codex-apply-patch-golden.mjs`, after pointing that script's hard-coded `CODEX_ROOT` at your local `openai/codex` checkout.
