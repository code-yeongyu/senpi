# bun test

## Traps — each one cost a past session hours

Re-run on Bun 1.4.4 and 1.5.0 (2026-12-21); a row that names a version holds only there.

| Trap | Fact | Fix |
|---|---|---|
| Timeout reaches only the first file | `setDefaultTimeout()` in a preload is file-scoped (first file only); bunfig `[test] timeout` is silently ignored (bun#7789). Only slow hosts push tests past 5 s, so it looks like a Windows flake (2026-10-20) | `bun test --timeout 30000` on the command line, or a per-test third argument (`0` = no limit) |
| Zombie killer takes your DB with it | When a test times out, Bun SIGTERMs every child the test process spawned, including an embedded Postgres started in `beforeAll`; every later test in the file fails with "shutting down" and the failing set changes with host load (2026-10-23) | raise the budget for DB suites, or start the server outside the test process |
| Path without `./` is a name filter | `bun test path/file.test.ts` matches files whose path CONTAINS that string; `bun test ./path/file.test.ts` runs exactly that file | start exact paths with `./` or `/`; `-t <regex>` filters by test name |
| `[1.5]` unawaited `.resolves` / `.rejects` | they and `toThrow()` on an async function return a promise instead of blocking; without `await` the lines after it run first | `await expect(p).rejects…` in an `async` test |
| 1.4.x: `expect(p).rejects` hangs after a Worker reply | reached from the continuation of an awaited Worker message it deadlocks (bun#37189, closed 2026-12-05) | `const err = await p.then(() => undefined, (e) => e)` then assert on `err` |
| `mock.module()` reaches every importer | mocking a re-exporting entry replaces the function for modules importing it by relative path too. On 1.4.x a module mock or an unrestored `spyOn` also leaks into the files that run after it (2026-10-26/27); 1.5 clears mocks, spies and fake timers between files | copy the real namespace first (`{ ...(await import(x)) }`); on 1.4.x run `--isolate` or keep such a test in its own process |
| Preload patch of a builtin is invisible | a preload's `require("node:os").x = …` reaches product `import * as os` only if nothing ESM-imported that builtin before the patch; Bun snapshots the namespace at first ESM import and `module.syncBuiltinESMExports()` does not help (2026-10-29) | patch before any ESM import of the builtin, or use the product's env seam |
| Respawned `"bun"` is not this Bun | PATH can resolve to a mise shim or a stray older `bun` in a global `.bin`; the test's `calls.log` ENOENT hid a `--version` exit 1 (2026-09-28, 10-29) | spawn `process.execPath` — standalone Bun only (in a compiled host it is the host binary; resolve `bun` through PATH there, omo#12569); surface the child's stderr when a stub log is missing |
| Timed-out test keeps running | the per-test timeout marks the test failed but its body keeps executing; a body awaiting a never-settling promise is not ended at all, and `onTestFinished` runs while it is still awaiting (2026-10-12/16) | own async work in a hook registered before fixture removal; wrap a never-settles RED in an outer `timeout -k 5 <s>` |
| Shared-helper hooks bind once | an `afterEach`/`afterAll` at module scope of a helper several files import binds only to the FIRST importer; 16 files skipped cleanup and left 106 temp dirs (2026-10-10) | register per call with `onTestFinished(() => …)` inside the helper |
| `bun run --cwd pkg test file` runs everything | bun appends your positional AFTER the script's own (`vitest run test/ file`), so the whole suite runs (2026-09-21) | invoke the package's runner directly for one file |
| `bun test` on a package whose script runs another runner | on 1.4.x a Vitest suite fails to load or hangs (12 h, 2026-10-27); on 1.5 it runs, without the package's `vitest.config.ts` (next section) | read the package's `test` script first and use its runner for evidence |
| Root `pathIgnorePatterns` hides a package | a root bunfig pattern silently excluded a workspace's suite; the run was green with 0 of its files (2026-09-27) | run the package's own script or explicit paths and verify the discovered file count |
| Duplicate package.json key | every child prints `Duplicate key` on stderr, failing stderr-asserting tests (2026-10-24) | fix the JSON |

Flake tools: `bun test --rerun-each 20 ./x.test.ts` runs a file N times in one process (order/leak bugs); `--randomize --seed N` reproduces order-dependent failures; `--only-failures` re-runs what failed last time; `test.failing("name", fn)` inverts a known-red test so it alerts when it starts passing; `--bail` stops at the first failure (also stops every `--parallel` worker). `{ retry: 5 }` / `{ repeats: 20 }` as the test's third argument and `--retry <N>` contain a flake; they do not fix it.

## Vitest and Jest files `[1.5]`

`"vitest"` is a builtin module, so a file written for Vitest runs under `bun test` with nothing installed. Docs: <https://bun.com/docs/test/writing-tests#importing-from-vitest>

- Works: `vi.mock()` / `jest.mock()` hoisted above the imports (`vi.hoisted()` for any variable the factory reads, `importOriginal`, automock, `__mocks__/`), `test.extend` fixtures, `expect.soft`, `expect.poll`, `vi.waitFor`, `vi.stubEnv` / `vi.stubGlobal`, and `.snap` files written by Jest or Vitest.
- Not supported: browser mode, `bench`, in-source tests, Chai chains (`expect(x).to.equal(y)`), subpaths such as `vitest/config`.
- **`vitest.config.ts` is not read.** Move its options to `bunfig.toml`: `[test] environment = "happy-dom"`, `globals = "vitest"`, `preload = ["./setup.ts"]` (was `setupFiles`), `restoreMocks = true`.
- DOM tests: install `jsdom` or `happy-dom`, then `// @vitest-environment jsdom` (or `/** @jest-environment jsdom */`) at the top of a file, or `--environment jsdom` for the run.
- A file that imports from `"vitest"` (or runs with `globals = "vitest"`) gets Vitest semantics, where the same code under `bun:test` did not: the first test parameter is the context, not `done`; mocks are cleared before each test; a function RETURNED from `beforeEach` runs as teardown, so `beforeEach(() => send.mockClear())` calls the mock — use a block body; `afterEach` hooks run in reverse; hooks time out at 10 s; there is no `jest` global, so Testing Library's `waitFor` needs `shouldAdvanceTime: true` to move fake timers.
- A mocked module exports only what the factory returns: spread `await importOriginal()` to keep the rest. `mock.module()` is not hoisted, and it is the one that still reaches a package inside `node_modules`.

## Parallel, isolate, shard, select

```bash
bun test --parallel[=4]                 # worker processes (N = CPU count); implies --isolate; coverage and JUnit are merged
bun test --isolate                      # per file: new globalThis and module registry, leaked servers/timers/children closed, --preload re-run
bun test --isolate=modules --parallel   # [1.5] fresh modules, mocks and DOM but one shared global: keeps JIT code, so it is faster
bun test --shard=1/3                    # deterministic, 1-based; an empty shard exits 0; works with --changed and --randomize
bun test --timings=t.json --update-timings   # record per-file durations; --shard and --parallel then cut by time, slowest first
bun test --changed[=main]               # tests whose import graph reaches the diff (tsconfig paths followed); --watch re-filters
bun test --files-from list.txt          # [1.5] run exactly the files a list names
bun test --check                        # type-check test files and imports first; no tests run on a type error
bun test --aot                          # [1.5] compile tests and imports ahead of time (an 816-test suite: 139.7 s → 56.9 s, 2026-12-19)
```

- `--isolate` is how Jest and Vitest behave by default: reach for it when a test passes alone and fails in the suite. `--no-isolate` opts a `--parallel` run out. Under `--isolate=modules`, `node:` builtins are shared, so later files see a test's changes to their exports.
- Workers expose 1-indexed `JEST_WORKER_ID` / `BUN_TEST_WORKER_ID`. A test file whose top-level `await` can never settle fails at once `[1.5]`; on 1.4.x the run hangs after printing the file name.

## Fake timers

`jest.useFakeTimers()` controls `setTimeout`, `setInterval` and `Date`; `Bun.cron` schedules follow the fake clock, and `@testing-library/react`'s `waitFor` advances instead of sleeping. `[1.5]`: the synchronous advance functions no longer run promise callbacks between timers (use `advanceTimersByTimeAsync()`), a timer function saved before `useFakeTimers()` and `node:timers` stay real, and a second `useFakeTimers()` drops pending timers.

## Also in bun:test

- `expectTypeOf<T>()` type assertions; `test.if/skipIf/todoIf(cond)`; `onTestFinished(fn)` runs after all `afterEach` hooks (serial tests only).
- `bun test --inspect` / `--inspect-brk` attaches the debugger; `--cpu-prof` / `--heap-prof` write one profile per worker `[1.5]`; `--reporter=junit --reporter-outfile=x.xml` (retries appear as `<flakyFailure>`, `--reporter-junit-suites=flat` flattens `[1.5]`); inside GitHub Actions, failures are emitted as annotations automatically.
- `--coverage-reporter=lcov` implies `--coverage`. Skipped branches (`||`/`??`/`?.` right sides, code after an `await` that never resumed) and implicit constructors count as uncovered since 1.4.4, so re-check `coverageThreshold` after an upgrade.
- `--update-snapshots` keeps the old file when a run ends early (`--bail`).

## Behavior changes in 1.5 that fail an existing suite

- Mocks, spies and fake timers no longer carry into the next file, and a module that imports or creates a mock is evaluated again per file: move setup every file needs into `--preload`, and expect one-time module setup to run again.
- `toEqual()` and `Bun.deepEquals()` never treat two different functions as equal (two `jest.fn()` mocks used to be); `expect.stringMatching("a.c")` reads the string as a RegExp — `expect.stringContaining()` for a substring.
- `test.each` titles print `%o` and `%p` differently, which changes snapshot keys and `-t` filters; snapshots print `expect.any(URL)` as `Any<URL>` — `--update-snapshots`.
- `test.failing` no longer passes because of an uncaught exception or unhandled rejection.
- `bun test ./a .` and `bun test ../` also run the tests in the current directory.
- Since 1.4.0: `jest.resetAllMocks()` drops implementations (`clearAllMocks()` keeps them), and `toContain()` compares with `===` (`[NaN]` no longer contains `NaN`).
