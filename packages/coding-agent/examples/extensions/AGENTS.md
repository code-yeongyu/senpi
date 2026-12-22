# packages/coding-agent/examples/extensions

Flat catalog of executable extension examples plus multi-file extension packages. Load any single file with `senpi -e <path>.ts`; per-example docs live in `README.md`.

## STRUCTURE

```text
*.ts                        Single-file examples, one pattern each (kebab-case)
subagent/                   Subagent tool: single/parallel/chain dispatch (~1k LOC)
custom-provider-anthropic/  OAuth + Anthropic-compatible streaming provider
custom-provider-gitlab-duo/ Provider against GitLab Duo
gondolin/                   Route built-in tools + `!` commands into a Gondolin micro-VM
sandbox/                    OS-level sandboxing via @anthropic-ai/sandbox-runtime
plan-mode/                  Read-only planning mode (generated instructions)
chatgpt-subscription-usage/ Codex usage limits as a footer status
two-line-footer/            Custom footer layout
dynamic-resources/          Dynamic resource examples
with-deps/                  Extension with its own private dependency manifest
doom-overlay/               WASM Doom rendered as live overlay; doom/build/ is committed output of doom/build.sh
```

## WHERE TO LOOK

| Task | First choice |
|---|---|
| Register tool/command/flag/shortcut/renderer | `tools.ts`, `commands.ts`, `dynamic-tools.ts`, `custom-header.ts` |
| Built-in tool override or rendering | `minimal-mode.ts`, `built-in-tool-renderer.ts` |
| Overlays, focus, geometry | `overlay-test.ts`, `overlay-qa-tests.ts`, `widget-placement.ts` |
| Provider auth/payload | `custom-provider-anthropic/`, `provider-payload.ts` |
| Persistent state via session entries | `todo.ts`, `tic-tac-toe.ts`, `bookmark.ts`, `handoff.ts` |
| Prompt/preset/config files | `preset.ts`, `prompt-customizer.ts`, `system-prompt-header.ts` |
| Games / keyboard input | `snake.ts`, `space-invaders.ts`, `tic-tac-toe.ts` |
| Search-exposed tools (`exposure: "search"`) | `searchable-tools.ts` |
| RPC/UI child process | `../rpc-extension-ui.ts`, `rpc-demo.ts` |

## CONVENTIONS

- `preset.ts` reads `presets.json` from `getAgentDir()`, then from `CONFIG_DIR_NAME` under the cwd; the project file wins. `provider-payload.ts` logs raw payloads and response headers to `provider-payload.log` in that project directory.
- `overlay-qa-tests.ts` is a runtime QA extension (many overlay commands, timers, spawned streaming processes), not a conventional test target.

## ANTI-PATTERNS

- Custom tools MUST truncate output (`truncated-tool.ts` demonstrates ripgrep wrapping with 50KB/2000-line caps).
- `tic-tac-toe.ts` never exposes the user's cursor to the agent, and its move-and-play calls stay in one response with `executionMode: "sequential"`; that ordering is what the example teaches.
- Never leave timers or child processes alive past `session_shutdown`.
- Shell/process-delegating examples (`ssh.ts`, `interactive-shell.ts`, `inline-bash.ts`, `auto-commit-on-exit.ts`, `git-merge-and-resolve.ts`) cross trust boundaries; adopt deliberately, never as boilerplate.

---

Parent: `examples/AGENTS.md` (import rules, factory discipline, validation).
