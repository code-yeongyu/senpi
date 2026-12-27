# packages/coding-agent/src/core/tools

Built-in tool implementations. **Prefer extensions for new tools** — this dir exists only for tools that ship in upstream `pi-mono` and need parity. The senpi-specific extras (`apply_patch`, web search, code execution, computer use) are builtin extensions, not core tools.

## FILES

```
tools/
├── index.ts                     # Tool definition exports (read, bash, powershell, edit, write, grep, find, glob, ls)
├── bash.ts                      # Local bash tool: bash-core.ts + renderers, temp-file spill, local shell, detached-group tracking
├── read.ts                      # Local read tool: read-core.ts + renderers, photon image processing, fs path variants
├── write.ts                     # Local write tool: write-core.ts + renderers, fs baseline, machine-ops mutation queue
├── edit.ts                      # Local edit tool: edit-core.ts + renderers, machine-ops mutation queue
├── bash-core.ts, bash-schema.ts # Worker-safe bash core (schema, description, execute over a ToolMachine, output shaping)
├── shell-operations.ts          # One process.exec per command over a ToolMachine; ShellExecHost carries host specifics
├── shell-output.ts              # Redaction, throttled updates, spill settlement and the model-facing bash text
├── posix-signals.ts             # Signal numbers per machine OS for the 128 + n exit code of the worker path
├── read-core.ts, read-text.ts   # Worker-safe read core; read-text.ts shapes a text read (fold, truncation, notices)
├── write-core.ts, edit-core.ts  # Worker-safe write and edit cores
├── coding-tools-core.ts         # createCoreCodingTools: the four cores in createCodingTools order
├── tool-machine.ts              # ToolMachine binding over any MachineOps (worker-safe); machine.ts adds the local default
├── file-tool-host.ts            # Injected host pieces with worker defaults: POSIX paths, in-isolate queue, read variants
├── fs-error-code.ts             # Maps machine-ops error codes back to the fs codes the tools show
├── encoding.ts                  # UTF-8/base64 helpers without the Buffer global
├── output-accumulator-core.ts   # Streaming output state behind an OutputSpill; output-accumulator.ts adds the temp-file spill
├── machine-output-spill.ts      # OutputSpill that keeps the full output in a file on the tool machine
├── edit-diff.ts                 # Fuzzy matching + diff helpers for the edit tool (fuzzyFindText, generateDiffString)
├── edit-preview.ts              # computeEditsDiff: fs-reading preview for the edit renderer
├── diff-render.ts               # renderToolDiff() — diff rendering shared by edit, write, and gpt-apply-patch previews
├── powershell.ts                # PowerShell tool over the shared shell core
├── windows-nul-redirect.ts      # Rewrites bash redirects to `nul` so Windows never creates a file named nul
├── secret-output-redactor.ts    # One redactor per output stream; holds incomplete tokens until EOF
├── bounded-realpath.ts, filesystem-policy.ts  # Re-exports of the machine-ops path and policy helpers
├── syntax-check.ts, bun-syntax-check.ts  # Syntax verdict on edited files
├── renderers/                   # TUI renderers of the built-in tools
├── grep/                        # Search tool: native engine or ripgrep (grep.ts re-exports it)
├── find.ts, glob.ts             # Path search tools (gitignore-aware); glob reuses find's options
├── ls.ts                        # Directory listing
├── file-mutation-queue.ts       # Serializes write/edit/apply_patch on the same file
├── tail-window.ts               # Bounded decoded tail window used by OutputAccumulator
├── output-accumulator.ts        # Bounded streaming output snapshots; temp-file fallback preserves full output
├── path-utils.ts                # Path expansion, cwd resolution and read-path variants
├── render-utils.ts              # ANSI / chalk / panel helpers shared across renders
├── tool-definition-wrapper.ts   # Helper to wire ToolDefinition + render + execute
├── truncate.ts                  # Output truncation policy
└── changes.md                   # Fork tracker
```

## TOOL DEFINITION SHAPE

`ToolDefinition` in `../extensions/types.ts` is the contract. The schema field is `parameters` (TypeBox), `execute` takes `(toolCallId, params, signal, onUpdate, ctx)`, and `renderCall`/`renderResult` return TUI components.

## WORKER-SAFE CORES

`src/tools-core.ts` (`@code-yeongyu/senpi/tools-core`) exports the cores. Nothing reachable from it may import a Node builtin or use the `Buffer`/`process` globals; `test/tools-core/worker-bundle.test.ts` bundles it for a browser target. Host differences are injected options with the local default in the local tool file, never runtime sniffing. `test/tools-core/parity.test.ts` runs core and local tools on one fake machine and requires identical content and details.

## CONVENTIONS

- **Prompt text is shared**: `promptSnippet`, `promptGuidelines` and `fullPromptGuidelines` can reach every model's system prompt. Keep them short and exact. The bash snippet in `bash-schema.ts` recommends `rg`; do not change it back to `grep`.
- **File mutation queue is mandatory** for any tool that modifies on-disk content. Bypassing it causes interleaved-write corruption.
- **Output accumulator + truncate** must be used for long stdout. Streaming the entire output is forbidden — it will blow the context window.
- **Renderers return TUI nodes**, never raw strings. Use `render-utils.ts` helpers.

## ANTI-PATTERNS

- Hardcoding output limits — go through `truncate.ts` policy.
- Importing extension code. Type-only imports from `../extensions/types.ts` are the one exception.

## NOTES

- The `apply_patch` tool exists as a **builtin extension** under `extensions/builtin/gpt-apply-patch/`, NOT here. Its hunk math is self-contained (`patch-diff.ts` on the npm `diff` package); the piece it shares with core tools is `diff-render.ts`.
- `read.ts` passes image bytes through `utils/image-process.ts` before returning them to the model.
- `find.ts` is gitignore-aware; the regression suite covers nested gitignore + glob behavior (`test/suite/regressions/3302-…`, `3303-…`).
