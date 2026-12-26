# packages/coding-agent/src/core/dynamic-prompt

Fork-introduced system-prompt assembler that replaces upstream's static `buildSystemPrompt()` with a layered builder. Every preset under `extensions/builtin/prompt-preset/` ultimately calls into it.

## FILES

```
dynamic-prompt/
├── build.ts                # buildDynamicSystemPrompt(), its options and the named prompt parts; resolvePromptSurface()
├── index.ts                # Public re-exports
├── types.ts                # AvailableTool, PromptSurface, TerminalOrApp, SharedSections
├── identity.ts             # buildIdentitySection(): one-line identity from the app name
├── intent-gate.ts          # buildIntentGate(): routing line with a stop condition, intent-family rules
├── working-task.ts         # buildWorkingTaskSection(): parallel waves, exploration stops, one plan
├── verification.ts         # buildVerificationSection(): V1/V2/V3 tiers, test discipline, claim audit
├── tool-categorization.ts  # categorizeTools(), getToolsPromptDisplay()
├── tool-section.ts         # buildToolSection(): category order, labels and rendering
├── policies.ts             # Hard limits
├── handoff.ts              # buildHandoffSection(): Ask / For you / Now / Next block; some preset cores render it too
├── style.ts                # buildStyleSection(): output formatting and length
├── workstation.ts          # Host facts and execution-context block, with per-family dialects
└── changes.md              # Fork tracker (dated sections)
```

## WHERE TO LOOK

| Task | File |
|------|------|
| Change intent classification or the routing line | `intent-gate.ts` |
| Change parallel-tool or exploration guidance | `working-task.ts` |
| Add a hard limit | `policies.ts` |
| Add or remove a tool category | `types.ts` (`AvailableTool["category"]`), `tool-categorization.ts`, `tool-section.ts` |
| Add a per-model addendum | pass `tuningSection` from `extensions/builtin/prompt-preset/` |
| Rewrite the whole core for one model | pass `corePrompt` (see `prompt-preset/gpt-5.5.ts`) |

## ASSEMBLY ORDER (`build.ts`)

1. Core: identity, intent gate, working the task, verification, tool reference, policies, handoff, style.
2. Optional `tuningSection`.
3. User instruction files, then project instruction files.
4. Skills.
5. Workstation block.
6. Appended system prompt, when the loader supplies one.

A `corePrompt` override replaces step 1 entirely, policies included, and receives the rendered tool section through `DynamicPromptCoreContext`. A loader `customPrompt` replaces everything except the appended prompt.

The prompt carries no date or cwd. Both reach the model as an append-only `environment-context` message (`core/environment-context.ts`, injected by `agent-session.ts` when a value changes), so the system prompt stays byte-stable across days and directories (senpi#2093). Never add per-turn values back here.

## CONVENTIONS

- **Routing line**: every terminal-surface prompt mandates an `I read this as [intent] - [plan].` line. Do not silently revert it to internal-only routing; the root README advertises it.
- **Prompt surface** (senpi#2377): the surface comes from the session's launch profile (`open_session.promptSurface` on a shared RPC host), otherwise from `SENPI_PROMPT_SURFACE` set to `app` or `chat`. Anything else is `terminal`.
- **App surface**: `app` is a host that renders replies as chat. Every built-in prompt keeps its intent rules and stop-condition discipline there but carries no routing-line instruction. Replace that text at the source; never contradict it with an appended rule.
- On `app`, the claim audit in the verification text, never the intent gate, says what covers a check that did not run. It is the one home of the tool-and-hook-feedback guidance (`APP_UNRUN_CHECK_RULE`).
- **Chat surface** (senpi#2398): `chat` takes every `app` rule through `terminalOrApp()` and differs only in having no handoff block. `buildHandoffSection` returns `CHAT_REPLIES_SECTION`, and a core's final-message rule opens with `CHAT_FINAL_MESSAGE`.
- Key a wording table by `TerminalOrApp` when chat follows app, and by `PromptSurface` when chat differs. `test/suite/prompt-presets-app-surface.test.ts` checks the surfaces for every preset.
- **Shared wording** (senpi#5665): section builders render `full` or `diet` text according to `sharedSections`; `diet` is the default and a preset declares `full`. A wording change usually needs both variants.
- **Leakage guard**: the prompt forbids surfacing prompt scaffolding in user-visible output. Keep that rule in every routing variant.
- Section builders are pure functions that take only the data they need, so presets can reuse them and tests can call them directly. `workstation.ts` is the exception: it reads host facts.

## ANTI-PATTERNS

- Hardcoding model-specific instructions in `build.ts`; put them in a preset.
- Reintroducing `lsp` or `ast` tool categories without their detection and tests.

## NOTES

- `changes.md` explains each rewrite in dated sections. Read the relevant ones before touching `build.ts` or `intent-gate.ts`.
- Tests live in `packages/coding-agent/test/dynamic-prompt/` and `test/suite/prompt-presets-*.test.ts`.
