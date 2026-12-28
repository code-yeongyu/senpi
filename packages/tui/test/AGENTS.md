# packages/tui/test

`node:test` suite asserting rendered escape sequences against a simulated terminal. Test command and multiplexer setup are in `../AGENTS.md`.

## WHERE TO LOOK

| Task | File |
|---|---|
| Terminal simulation helper | `virtual-terminal.ts`, `VirtualTerminal`: `write`/`resize`/`flush`/`getViewport`/`getScrollBuffer`/`waitForRender` |
| Shared themes | `test-themes.ts`: `defaultSelectListTheme`, `defaultMarkdownTheme`, `defaultEditorTheme` |
| Editor behavior | `editor.test.ts` (autocomplete, history, Unicode, wrapping, markers, sticky columns) and `editor-*.test.ts` |
| Core render/diff, alt-screen, overlays | `tui-render.test.ts`, `tui-alt-screen.test.ts`, `overlay-non-capturing.test.ts` |
| Forbidden-regression guards | `external-stdout-guard.test.ts`, `cursor-write-hygiene.test.ts` |
| Perf harness | `perf-trend-local.test.ts`, `render-churn-bench.ts` (inspector profiles), `frame-cost-harness.test.ts` (validates the bench JSON) |
| Multiplexer environment | `setup-multiplexer-env.mjs` (imported globally by the test script) |

## CONVENTIONS

- Assert exact ANSI/OSC/APC bytes and viewport/scroll-buffer state via `VirtualTerminal`, never DOM or snapshot abstractions.
- Naming is behavior-oriented: `regression-*`, `*-characterization`, `*-contract`, `*-repro`.
- Filesystem autocomplete tests build isolated tmpdir trees. The `fd` cases run the real binary and are skipped when it is not installed, so install `fd` before changing that path; quoted paths, symlinks, hidden files, and `./` prefixes are explicit seams.
- Files without the `.test.ts` suffix are shared helpers or manual utilities outside the runner glob.
- `stdin-buffer.test.ts` deliberately supports both `node:test` and Vitest APIs through a compat wrapper.

## ANTI-PATTERNS

- New tests synchronize on render/event signals (`waitForRender`, flush), never fixed `setTimeout` sleeps. Several older tests still sleep (for example `loader.test.ts`, `layout.test.ts`, `editor.test.ts`); do not extend or copy those sleeps.
- Do not relax byte-exact terminal assertions; characterization contracts pin cursor/clear/SGR/OSC sequences.
