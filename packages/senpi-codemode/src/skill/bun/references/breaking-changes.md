# Upgrading Bun — behavior changes

Read the section for each version boundary the project crosses. Most code is unaffected. Full lists: <https://bun.com/blog/bun-v1.5#upgrading-to-1-5>, <https://bun.com/blog/bun-v1.4#upgrading-to-1-4>.

## 1.4.x → 1.5.0

Rows marked (measured) were run on 1.4.4 and 1.5.0 on 2026-12-21; the rest come from the release notes.

| Change | Migration |
|---|---|
| `Bun.serve()` is in production mode unless `--hot`/`--watch` or `development: true` (measured); `development: false` no longer implies `reusePort` | `bun --hot server.ts` for dev scripts; `reusePort: true` for multi-process servers — [http-networking](http-networking.md) |
| `bun build` builds for production whatever `NODE_ENV` says (measured) and inlines `.env.production` | `--development`; `--env-file`, `--define` — [build](build.md) |
| `.resolves`, `.rejects` and async `toThrow()` return a promise in `bun test` | `await` them |
| `vi.mock()` / `jest.mock()` are hoisted; mocks, spies and fake timers no longer leak into the next file (measured); `import … from "vitest"` now means Vitest semantics, not an alias of `bun:test` | [test](test.md); import from `bun:test` to keep the old behavior |
| A top-level `await` that nothing can settle warns and exits 13; 1.4 kept waiting (measured). A signal listener does not keep the process alive | hold the process with a server or `setInterval(() => {}, 60_000)` |
| `bun check` follows TypeScript 7.1 and writes `tsconfig.bun-check.tsbuildinfo` for `incremental`/`composite` projects (measured) | fix the new errors; ignore `*.tsbuildinfo` |
| `bun check`, `bun lint`, `bun fmt`, `bun compile` are builtin commands; a same-named script, file or binary still wins (measured) | `--no-script` |
| Bun Shell: `A=1 cmd` sets `A` for that command only, and now overrides an existing variable (measured); an unclosed quote (`echo Don't`) throws (measured). Also in package.json scripts on Windows | `export A=1` when later commands need it |
| `Bun.write(fd, "")` no longer truncates (measured); `Bun.write(path, "")` still does | `fs.ftruncateSync(fd)` |
| `Bun.gunzipSync()` decompresses every member of a concatenated gzip file (measured); compressed output has different bytes | re-record hashes of compressed data, including the `bun pm pack` shasum |
| A missing `Bun.file()` in a `Bun.serve()` response is a 404, was 500 (measured); `fetch()` sends the method you asked for | — |
| A flag's value is no longer mistaken for a command: `bun --cwd build server.ts` runs `server.ts` (measured); `bun --cwd publish install` is an error | write `--cwd=publish` |
| JSX options from `bunfig.toml`, `--jsx-*` or `Bun.build()` override `tsconfig.json` (the reverse before) | delete the option Bun used to ignore |
| Bundles: `import * as ns` objects are read-only, `onResolve({ namespace })` matches the importer's namespace, inputs are not overwritten, file-name hashes change, CSS targets Chrome 111 / Safari 16.4 | [build](build.md) |
| `ca: []` trusts no certificate; `Bun.connect`/`net.connect` report the real errno | [security](security.md) |
| Node alignment: `req.socket`, `https.Server`, `listen("")`, `"module-sync"`, `Intl` (CLDR 49), reworded error messages; no libuv on Windows | [node-compat-platforms](node-compat-platforms.md) |
| S3 keys keep a trailing slash; `Bun.redis` resubscribes after a reconnect and throws on `undefined` arguments; `Bun.Archive.write("a.zip", files)` writes a zip | [runtime-apis](runtime-apis.md) |
| Macros run on their own thread; `child_process.fork("./worker.js")` in a compiled executable runs that file; `bun build --compile` output is bigger | [build](build.md) |
| `BUN_JSC_useSharedArrayBuffer` is renamed `BUN_JSC_alwaysUseSharedArrayBuffer`, and Bun refuses to start while the old name is set | rename it |
| `process.version` is `v26.12.1`; `console.log()` skips non-enumerable properties; `import()` of a `file:` URL keeps its query (`?t=1` and `?t=2` are two modules) | — |

## Older boundaries — crossing from 1.3 or 1.4.0-1.4.3

All of this is in force on every Bun the skill covers; most likely to bite first.

- **Node.js 26**: native addons need a `NODE_MODULE_VERSION` 147 build; `res.writeHeader()` is gone (`res.writeHead()`); paused-mode `readable.read()` returns ONE chunk — loop until `null`.
- **New monorepos default to the isolated linker**; existing lockfiles keep hoisted. `linker = "hoisted"` in bunfig.toml opts out.
- **Bun invoked as `node`** (`bun --bun`, a node symlink) does not load `.env`: pass `--env-file`.
- **`Bun.YAML` is YAML 1.2** (`yes`/`no`/`on`/`off` are strings; GitHub Actions `on:` parses as `"on"`) and **`Bun.TOML` / `bunfig.toml` are strict** (an unquoted string is a `SyntaxError` at startup).
- `Bun.Glob`: `*( )`, `!( )`, `@( )` and `{1..3}` are patterns, also in `--filter`, `workspaces`, `files` and `sideEffects`; escape a literal parenthesis as `[(]`. An 11-group `{a,b}` allowlist that 1.4.3 refused matched on 1.4.4 — re-test auth boundaries after a Bun bump (2026-10-25).
- `bun install` rejects unknown flags; Linux installs skip the other libc's native builds, so tools that filter optional deps by os/cpu must also filter `libc` (desktop stage-lock broke); `file:` folders are hardlinked; `bun.lock` gained `hasInstallScript`/`libc`, which an older Bun drops on save — pin one Bun per repo.
- WebSocket: the client `close` event waits for the closing handshake (`1005` without a code, `1006` after 30 s or on a failed connect); in `ws` an `'error'` without a listener is an uncaught exception; `close()` leaves `readyState` at CLOSING — await `close`.
- `fetch`: duplicate headers are combined with `, `; `clone()` throws after the body was read; network errors are `TypeError` with an errno `.code` — retry with a NEW `fetch()`.
- `Bun.serve`: `server.publish()` returns `0` (dropped) or `-1` (backpressure); `server.stop()` waits for in-flight requests (`stop(true)` forces).
- `Bun.SQL`: `affectedRows` is a number, `sql.array([...])` needs a type, MySQL `DATETIME` decodes as UTC, MariaDB JSON columns arrive parsed. SQLite 3.54 (1.4.5) refuses to add, rename or drop a column named `rowid`, `oid` or `_rowid_`.
- `Bun.cron.parse()` and in-process schedules use LOCAL time (`{ tz: "UTC" }`); `.xml` imports return the parsed document; `"jsx": "react-jsx"` emits `jsx`, not `jsxDEV`.
- `node:`: `dns.lookup()` uses the system resolver on Linux (`Bun.dns.lookup(name, { backend: "c-ares" })` for the old one); fs/dns callback exceptions are `uncaughtException`; `child_process.spawn()` ignores `options.encoding`; `X509Certificate` serials are UPPERCASE hex.
- Coverage counts skipped branches as uncovered; PID 1 exits `128 + signal` on `docker stop`.
