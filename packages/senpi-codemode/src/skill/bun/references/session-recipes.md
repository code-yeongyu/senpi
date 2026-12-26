# Session recipes — Bun.$, Bun.spawn, secrets, debugging

Every trap here was paid for by a past agent session (dates are the memory notes) and re-run on Bun 1.4.4 and 1.5.0 on 2026-12-21. Read the trap, apply the one-line fix.

## Bun.$ — a bash-like shell parsed by Bun, not `/bin/sh`

Docs: <https://bun.com/docs/runtime/shell>

```ts
const { stdout, exitCode } = await $`git status --porcelain`.nothrow().quiet(); // never throws, no echo
const text = await $`ls`.text();   const pr = await $`gh pr view 1 --json state`.json();
for await (const line of $`cat big.log`.lines()) {}
await $`bun run build`.cwd("/repo").env({ ...process.env, CI: "1" });
```

| Trap | What happens | Fix |
|---|---|---|
| `${"a b c"}` | ONE argv entry — vitest reported "No test files found" with rc 0 and the gate looked green (2026-09-21) | pass an array: `${["a", "b", "c"]}` spreads into separate args |
| `$?`, `for`/`while`/`until … done` | `$?` stays the literal text; loop keywords are `command not found`, and `while`/`until` still exit 0 (2026-10-10, 10-22). `$VAR`, `$(…)`, `if`, pipes, `&&`/`\|\|` and `2>&1` do work | run real bash: `Bun.spawn(["bash", "-c", script], { env: process.env, stdin: "ignore" })` or `` $`bash -c ${script}` `` |
| `${"echo a; echo b"}` | an interpolated string is one word, so the whole text is looked up as a command name | pass the script to `bash -c` as above |
| `VAR=x cmd` prefix, before 1.5 | cannot override a variable that is already set — `` $`HOME=/x printenv HOME` `` prints the real HOME first (2026-10-25). 1.5 applies it, to that one command | `.env({ ... })`, or `Bun.spawn(cmd, { env })` |
| `ssh host <<'EOF' … EOF` | heredocs are not parsed; the body ran on the LOCAL host (2026-10-23) | `Bun.spawn(["ssh", host, "bash -s"], { stdin: new Blob([script]) })`, or scp a script file |
| Globs in `${...}` | literal; only patterns written in the template expand | write the pattern in the template |
| NUL byte in an env value | value truncated; `.env()`/`.cwd()` throw `ERR_INVALID_ARG_VALUE` | strip NULs |

Builtins (`cd ls rm echo pwd cat touch mkdir which mv seq dirname basename`) run in-process, so `cd` persists across `;` within one template. `$.escape(str)` shell-quotes a string; `$.braces("a{b,c}")` expands braces; `bun run ./script.sh` runs a `.sh` file through this shell on every OS.

## Bun.spawn — the child gets the STARTUP env, not `process.env`

`Bun.spawn`/`spawnSync` without `env` give the child the environment the process started with. A `process.env.X = …` set at runtime — hermetic HOME/TMPDIR from a test preload — never reaches an env-less child, and a `delete process.env.X` does not remove it; `Bun.$` and `node:child_process` do pass the current `process.env` (omo#11259, 2026-10-25). Always pass `env: process.env` or an explicit object.

```ts
const proc = Bun.spawn(["bash", "-c", script], {
  env: process.env, cwd, stdout: "pipe", stderr: "pipe", stdin: "ignore",
  timeout: 60_000, killSignal: "SIGKILL",   // the child dies, not the eval cell
  onExit(p, code, signal) {},
});
const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
const code = await proc.exited;
proc.resourceUsage(); // { maxRSS, cpuTime: { user, system } } — measure, do not guess
```

- `stdin: "ignore"` (or write then `.end()` the `FileSink`) for any child that may read stdin: a `bun -e` program reading stdin, an unended `stdin: "pipe"`, or `promisify(execFile)` with `input` (Bun ignores it) waits for EOF forever; under ssh it orphans and blocks later jobs (2026-08-31, 2026-10-30).
- Re-spawning Bun: use `process.execPath` only when this runtime is standalone Bun — `"bun"` from PATH has resolved to a mise shim that refused a temp HOME, a stray 1.4.0 in `~/.bun/install/global/node_modules/.bin` and a vite-plus shim (the `bun test vX.Y.Z` header line is the tell, 2026-09-28, 10-26, 10-29). Inside a compiled binary `process.execPath` IS the host binary, so spawning it with a script path starts another agent instead of running the script (omo#12569): resolve `bun` through PATH there — senpi appends a real Bun shim to PATH — and never hand a script path to an unverified `process.execPath`. See [build](build.md).
- A signal sent is not a child gone: one that ignores SIGTERM keeps running after `proc.kill()` returns (and after `killed` turns true on a `node:child_process` child). Await `proc.exited` with a deadline, then `proc.kill("SIGKILL")` (2026-10-02). On Windows `proc.kill()` ends the child at once and no SIGTERM handler runs: ask a child that must clean up to stop over stdin or IPC.
- **The js eval kernel SIGKILLs every `Bun.spawn` child when its cell settles** — four Chromium launches in a row died 0.05-9 s after the launching cell completed, and a child parked in `globalThis` does not survive (2026-09-16/10-17). Anything that must outlive a cell (browser, daemon, dev server, `ssh` running a remote job, a `git commit` with slow hooks) starts through `tool.monitor({ command })` or `tool.bash({ run_in_background: true })`; keep only its id/pid in `globalThis`. Conversely `bun --no-orphans script.ts` makes a script exit when its parent dies and SIGKILL every descendant on exit. A stopped long `Bun.$` cell restarts the whole kernel and loses every global; keep helpers in an importable file and restore with `Object.assign(globalThis, await import(path))` (2026-10-02).
- IPC with a Bun child: `Bun.spawn([bunPath, "child.ts"], { env: process.env, ipc(message, child) {} })` (`bunPath` chosen as above), then `child.send(value)`; the child uses `process.send(value)` and `process.on("message", fn)` (structured-clone values).
- PTY: `Bun.spawn(["bash"], { terminal: { cols, rows, data(term, chunk) {} } })` then `proc.terminal.write()/resize()` on Linux, macOS and Windows — replaces node-pty and the macOS `script -q /dev/null` trick.
- `Bun.spawnSync` blocks the kernel thread and cannot be interrupted: never in an eval cell. `maxBuffer` kills a chatty sync child; its `exitCode` is `null` when a signal ended the child.
- `signal: AbortSignal.timeout(ms)` works for `fetch` and `spawn` alike (`killSignal` picks the signal).

## Secrets and env

- `Bun.secrets.get({ service, name })` / `.set({ service, name, value })` / `.delete()` — macOS Keychain, Linux libsecret, Windows Credential Manager (`persist: "local"` keeps it on one machine). A token read this way never sits in a file, argv, or an env dump; `null` when missing. Docs: <https://bun.com/docs/runtime/secrets>
- `bun --env-file=<(op read …) app.ts` or `echo A=1 | bun --env-file=/dev/stdin app.ts`: env from a pipe/FIFO, no `.env` on disk. `--no-env-file` (or `env = false` in bunfig) skips automatic `.env` loading in CI/prod; `bun --bun` and a `node` symlink never auto-load `.env`.
- `BUN_OPTIONS="--preload ./shim.ts"` injects flags into every `bun` invocation, including `bun -e`, `bun test` and `--compile` binaries. The entry point starts as soon as the last preload has loaded `[1.5]`: `await` async setup inside the preload.
- Corporate CAs: `NODE_EXTRA_CA_CERTS=/path/ca.pem` reaches every fetch/WS/Worker/node:https path when set before the process starts (assigning it from JS does nothing); `--use-system-ca` also works in compiled binaries but widens trust — [security](security.md) has the measured gaps (2026-10-26).

## Debugging and measuring inside a session

- `BUN_CONFIG_VERBOSE_FETCH=curl` prints every `fetch()`/`node:http` request as a copy-pasteable `curl` line plus request/response headers; `fetch(url, { verbose: true })` for one call.
- `process.memoryUsage().rss` on macOS matches Activity Monitor and `process.resourceUsage().maxRSS` its peak; `Bun.gc(true)` returns freed memory to the OS before returning, so RSS drops immediately; `estimateShallowMemoryUsageOf(obj)` from `bun:jsc` per object; `Bun.generateHeapSnapshot()` for DevTools; `bun --smol` / `new Worker(f, { smol: true })` on memory-constrained hosts.
- One-liners: `bun -p 'Bun.version'` prints an expression, `bun -e` runs code, `bun exec 'cmd | wc -l'` runs a Bun-shell string, `bun ./README.md` renders Markdown in the terminal.
- Kernel vs shell Bun: senpi bundles its own Bun, so the kernel's `Bun.version` can lag the shell's `bun --version` on one machine (1.4.3 vs 1.4.4 on 2026-10-31) — a newer-only feature returned false in the kernel and worked in a spawned `bun`.

## Files and streams

- `Bun.file(p).exists()`, `.size`, `.type`, `.text()/.json()/.bytes()/.stream()`, `file.delete()`; `Bun.write(path, data | Response | ReadableStream | Bun.file(other))` streams to disk and doubles as `cp`.
- **Two writes that destroyed data:** `Bun.file(p).writer({ append: true })` does not append — it wrote from offset 0 over an NDJSON results file and replaced 927 rows (2026-10-20); append incremental results with `node:fs` `appendFileSync` per batch, or write per-batch part files. A lazy `Bun.file(p)` handle written back to its own path loses the old content — `Bun.write(p, new Blob([prefix, Bun.file(p)]))` keeps only the prefix, and before 1.5 `Bun.write(p, Bun.file(p))` leaves 0 bytes on Linux and macOS (2026-10-30); read into a variable, then write. Check `wc -c` after any rewrite of a file you will hand to someone else.
- `Bun.readableStreamToText/JSON/Array/Blob(stream)`; `for await (const line of console)` reads stdin line by line; `Bun.stdin.stream()`.
- `Bun.resolveSync("pkg", import.meta.dir)`, `import.meta.dir/file/path/main`, `Bun.main` (entrypoint path), `Bun.which("gh")`.
