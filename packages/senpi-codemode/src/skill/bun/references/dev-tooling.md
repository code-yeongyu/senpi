# Dev tooling: check, lint, fmt, profilers

**`bun check`, `bun lint`, `bun fmt` and `bun compile` run the package.json script of the same name when one exists** (senpi, omo and the desktop repo all have a `check` script) and exit with the script's code: `bun check` in such a project printed the script's output and exited 0 with a type error present. `--no-script` reaches the builtin; `--help`, `bun lint --doctor` and `--explain` always do. On a Bun without the command the script runs with your flags appended, so `bun lint --no-script src` "passes" on 1.4.x (2026-10-22).

## bun check — TypeScript type checker (replaces tsc / tsgo)

Docs: <https://bun.com/docs/runtime/check>

```bash
bun check --no-script                 # whole project from the nearest tsconfig.json; every core; no `typescript` install needed
bun check --no-script src/index.ts    # one file and everything it imports
bun check --no-script -i              # [1.5] incremental: recheck only what a change affects (9 ms on a 721-file project when nothing changed)
bun check --no-script --no-follow-imports src/a.ts   # [1.5] load the project, report only the named files; @changed-files.txt works
bun check --no-script -b              # follow project references, like tsc -b
bun check --no-script --no-pretty     # one line per error, tsc --pretty false shape (default when piped)
bun run --check src/index.ts          # type-check, then run (also package.json scripts and --watch)
bun test --check  /  bun build --check   # no tests run / nothing is written on a type error; Bun.build({ check: true })
```

- Port of typescript-go: same errors, same codes, same positions as `tsc`. A difference from `tsc` is a Bun bug.
- 1.5 follows TypeScript 7.1 (1.4.x: 7.0) with no option to switch back, whichever `typescript` is installed: code that passed can get 7.1's new errors (TS2344 inside a distributive conditional type), and the default `target` is `es2026`.
- With `incremental` or `composite` in tsconfig, 1.5 writes `tsconfig.bun-check.tsbuildinfo`: add `*.tsbuildinfo` to `.gitignore`, and pass `--force` when checking code you do not trust, because Bun trusts that file.
- Type-check only: no emit (`bun build --dts` writes declarations), no language server — LSP diagnostics still come from the editor's TypeScript.
- Any compiler option works as a flag and overrides tsconfig: `bun check --noUncheckedIndexedAccess`. `--aot` also reports what `bun compile` would reject `[1.5]`.

## bun lint — ESLint- and oxlint-compatible linter `[1.5]`

Docs: <https://bun.com/docs/lint>

```bash
bun lint --no-script                  # reads eslint.config.*, .eslintrc.*, .oxlintrc.json or oxlint.config.ts and behaves like that tool
bun lint --no-script --type-aware     # adds the rules that need types (no-floating-promises), on bun check's checker
bun lint --no-script --fix            # applies only fixes that cannot change behavior or drop a comment
bun lint --no-script --staged --fix && bun fmt --no-script --staged   # pre-commit hook; --changed for CI
bun lint --doctor                     # which rules run natively, which packages you can uninstall
bun lint --explain <rule>             # the rule's doc page in the terminal
```

- With no config it runs the ESLint and typescript-eslint recommended rules plus `bun:test` rules (and the rules of hooks when `react` is a dependency): likely bugs are errors, style is a warning. Exit 1 on an error; `--max-warnings`, `--quiet`, `--rule`.
- Messages, exit codes, output formats and `eslint-disable` comments match the tool the config is for. With an ESLint config, `@typescript-eslint`, `react`, `react-hooks`, `import`, `prettier`, `json`, `markdown` and part of `n` run natively; other ESLint plugins load from `node_modules` and run as JavaScript, which is where the speedup ends.
- Limits: a JavaScript rule that needs full type information makes `bun lint` exit 2; ESLint's deprecated formatting rules (`semi`, `quotes`, `indent`) do not run; no language server.
- `[lint]` in bunfig.toml (`bun lint --init`): `typeAware = true`, `plugins = [...]`, and `[lint.rules] "no-console" = "warn"`.

## bun fmt — Prettier-compatible formatter (replaces prettier, oxfmt, lint-staged)

Docs: <https://bun.com/docs/format>

```bash
bun fmt --no-script                   # format the project; reads .prettierrc*, prettier.config.*, .editorconfig, .prettierignore, .oxfmtrc*
bun fmt --no-script --check           # list files that need formatting; exit 1 if any
bun fmt --no-script --changed[=origin/dev]   # only files that differ from the default branch (or a ref)
bun fmt --no-script --staged          # pre-commit: format staged files and re-stage them
bun fmt --doctor                      # how Bun reads your config; which prettier plugins/packages you can uninstall
```

- JS/TS/JSX, CSS/SCSS/Less, HTML/Vue/Svelte/Angular, JSON/JSONC/JSON5, YAML, TOML, Markdown/MDX, GraphQL, Handlebars, plus embedded code; byte-identical to Prettier 3.9.9 on 99.1% of its test suite.
- Built in: import sorting, Tailwind class sorting (uses the project's `tailwindcss`), `package.json` key sorting, Svelte. Unsupported plugins (e.g. `prettier-plugin-jsdoc`) print an error, skip their files, exit 2; a plugin that only adds a language no longer makes `bun fmt` skip your other files `[1.5]`.
- `[fmt]` in bunfig.toml takes every Prettier option by the same name (`bun fmt --init`).

## Markdown profilers — built for terminals and LLMs

```bash
bun --cpu-prof-md ./app.ts     # CPU profile as Markdown: hot functions by self time, call tree, who-calls-whom
bun --heap-prof-md ./app.ts    # heap profile as Markdown: total size, types by retained size, largest objects, retention chains
bun build ./src/index.ts --outdir ./dist --metafile-md=./dist/meta.md   # bundle-size analysis as Markdown
```

- When a Bun process is slow or leaking, run the `-md` variants and read the report directly — no DevTools round-trip. `--cpu-prof-md` credits idle gaps to the last sampled frame: count samples before filing a hotspot (2026-10-17).
- `bun --cpu-prof` / `--heap-prof` still write `.cpuprofile` / V8-compatible `.heapsnapshot`; with `bun test` they write one file per worker `[1.5]`.
- `BUN_CPU_PROFILE=1` turns on the CPU profiler for a process you cannot pass flags to (e.g. a framework-spawned worker).

Process lifetime (`--no-orphans`), env files, `BUN_OPTIONS`, memory measurement and `BUN_CONFIG_VERBOSE_FETCH=curl` are in [session-recipes](session-recipes.md).

## Watch and hot reload

`bun --watch app.ts` restarts the process on file change (`--watch-kill-signal=SIGTERM` picks the signal, `--no-clear-screen` keeps scrollback); `bun --hot app.ts` swaps modules in place without restarting — `Bun.serve` keeps its port, `Bun.SQL` keeps its connections, and `import.meta.hot.data` carries state across reloads. On 1.5 `--hot` or `--watch` is also what puts `Bun.serve()` in development mode. `bun test --watch` re-runs affected files.

## APM / tracing

- `node:inspector`: a `Session` can start/stop CPU profiles while the app runs (`Profiler.start`/`Profiler.stop`).
- `dd-trace` traces requests and `@datadog/pprof` profiles continuously; `@opentelemetry/instrumentation-http` and `-fs` export spans (not inside a `bun compile` executable, which cannot be patched).
- `node:diagnostics_channel` `[1.5]`: `fetch()` and `WebSocket` publish to the `undici:*` channels tracing libraries subscribe to; Bun publishes `http.server.*`, `net.*`, `child_process`, `worker_threads` and `sqlite.db.query`.
- Errors from async native APIs (`fs.promises`, `Bun.file()`, S3, DNS, `fetch`) point at the `await` in your code, not native frames.
