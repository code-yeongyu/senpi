# builtin/prompt-preset

Picks a system prompt by model family on `before_agent_start` and `model_select`, and falls back to the shared dynamic prompt (`core/dynamic-prompt/`) when nothing matches. An explicit user system prompt outranks every preset. The startup header is set once at session start and never rewritten.

Each preset's design notes and evidence are in its file header, and the history is in `changes.md`. Read the header before tuning a preset.

## SHARED FILES

| File | Role |
|---|---|
| `contract.ts` | Model id to preset name, in resolution order, and what each preset declares to other extensions |
| `matchers.ts` | Per-family model-id matchers |
| `presets.ts` | Settings and per-model overrides, then dispatch to the builder |
| `settings.ts` | `PromptPresetName` and the accepted `promptPreset` values |
| `active-preset.ts` | The active preset for other extensions (todotools, terminal, websearch, bash-timeout) |
| `file-operations.ts` | "Use the session's edit verb, not a heredoc" block, rendered from the active tool names |
| `execution-tooling.ts` | Eval-routing stance in Claude and Kimi dialects, rendered only when `eval` is selected |
| `gpt-eval-routing.ts`, `gpt-surface.ts`, `test-decision.ts` | Text shared by GPT presets |
| `rule-table.ts` | Renderer for presets built from rule data |
| `generation.ts`, `public.ts` | Public builder surface |

## PRESET KINDS

- **Thin** presets pass a `tuningSection` to `buildDynamicSystemPrompt`. They carry only what differs for that model; the shared core already owns identity, intent gate, exploration, verification, policies and style. GPT-5 to 5.4, Opus 4.x, GLM 5.x, DeepSeek V4 and Kimi K2 are thin.
- **Full-core** presets pass `corePrompt` and replace the shared core. GPT-5.5, GPT-5.6, GPT-6, Grok, Kimi K3 and K3.1, and the Claude 5 family use it. Argon and Neon rebuild the default core with a few spots changed.
- **Rule-table** presets are full cores rendered from a `*-rules.ts` table, where every sentence is a rule with an id, a section, and optional `requiresTool` and `surfaces`. GPT-6.2, GPT-6.3 and DeepSeek V4.1 Flash use it. Each table is that preset's own copy, so an edit to one never reaches another.

## SURPRISING MAPPINGS

- Order in `contract.ts` matters: dotted and dated releases must resolve before the generic family match.
- `gpt-6-astra` is a stable preset name for GPT-6 and 6.1. `presetCoreName` renders the 6.2 core for base Astra models and `gpt-6-astra.ts` for Sol, Luna and builds without a model.
- Kimi Code's rolling ids match exactly: `kimi-for-coding` is K2.8 and `kimi-for-coding-highspeed` is K2.7.
- `kimi-k3-1.ts` is a deliberate copy of `kimi-k3.ts`. Tuning K3 must not change K3.1.
- DeepSeek's own API serves its retired V4 Flash aliases with V4.1, so those ids get the V4.1 preset there.
- The wait-as-subscription (`tool.monitor`) guidance is not here. It lives in `packages/senpi-codemode/src/prompt/`, the only surface that can teach that call form.
- `test-decision.ts` is rendered by GPT-5.6 only. The rule tables carry their own `test-decision` rule.

## WHERE TO TUNE

| Task | Change |
|---|---|
| GPT-6.3, GPT-6.2 or DeepSeek V4.1 Flash | The rule that owns the behavior in its `*-rules.ts`. Measure the o200k token count before and after |
| GPT-5.6 execution discipline | `GPT56_EXECUTION_RULES` in `gpt-5.6.ts` |
| GPT-6 Sol and Luna | `GPT6_ASTRA_RULES` in `gpt-6-astra.ts` |
| GLM 5.2 and 5.3 | `GLM5_TUNING` in `glm-5.ts`; both render it |
| Older DeepSeek V4 | `DEEPSEEK_V4_RULES` in `deepseek-v4.ts` |
| Kimi K2.7 and K2.8 | `kimi-k2-code.ts`; both render it |
| First-turn todo default, todo-rule ownership, handoff cue, shared-section wording | The preset sets in `contract.ts` |

## ADDING A MODEL

1. Copy the closest preset file and name it after the model family, never a persona.
2. Add the matcher in `matchers.ts`, then the resolution branch, `PROMPT_PRESET_MODEL_CASES` and `AUTO_RESOLVED_PRESET_NAMES` in `contract.ts`.
3. Add the name in `settings.ts` (both the type and `VALID_PRESETS`) and the builder case in `presets.ts`.
4. Check every preset set in `contract.ts` and decide whether the new preset belongs in it.
5. Add tests only as the root `AGENTS.md` TEST AUTHORING GATE allows.

## CONVENTIONS

- Every tuning line must be documented for the target model: cite the vendor guide section or the preset's own evidence in the change record. A preset whose guide adds nothing beyond the core renders execution tooling only (`claude-opus-4-6.ts`).
- Do not restate in a thin preset what the shared core already says.
- A deliberate rewrite goes through `corePrompt`, never through a `tuningSection` that duplicates shared sections.
- Every GPT-5.x preset includes `buildFileOperationsTuning()`. Pass it the session's active tool names (`options.selectedTools`, or the names in `context.tools` from a `corePrompt`); a stale list drops the block or names an absent tool.
- Do not hardcode `apply_patch` in preset prose. The tool exists only where `gpt-apply-patch` activated it, and a preset can be pinned onto any model (#1968).
- Pair a prohibition with positive routing; negative-only directives lose to model priors.
- Do not mutate the builder options; spread them and add your fields.
- `resolvePresetName()` is cheap. `resolvePreset()` builds the whole prompt, so call it only when you need the text.

## TESTS

`packages/coding-agent/test/suite/prompt-presets-*.test.ts` cover resolution, forced settings and catalog coverage. Assert parsed rule data or equality with an exported constant, never pinned sentences. `prompt-presets-gpt-5-6.test.ts` is the reference shape: each directive is rendered exactly once, in its owning section.
