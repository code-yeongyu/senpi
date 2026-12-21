# Security: untrusted code and TLS

Bun 1.4.x and 1.5 tightened TLS and parsing defaults release by release. **A connection that worked before can now fail with a verification error — that is usually the fix working, not a bug.** Diagnose before loosening.

## Running code you do not fully trust

```bash
bun --disallow-code-generation-from-strings=strict --no-ffi-cc ./script.ts
bun --config=/path/to/empty.toml --tsconfig-override=/path/to/empty.json ./trusted-gate.ts   # trusted script, untrusted cwd
```

- `=strict` refuses to run any code that is not a Bun builtin or one of the program's own files: `eval`, `new Function`, `node:vm`, `data:` imports, `Worker(code, { eval })`, `module._compile`, plugins that return source text, macros; in a `--compile` binary even `.ts/.js` files on disk, including ones the program just wrote. Workers inherit it; `BUN_OPTIONS` can raise but not lower it. Node's plain flag (no `=strict`) blocks only `eval`/`new Function`.
- `--no-ffi-cc` (also implied by `--no-addons`) makes `cc()` from `bun:ffi` throw `ERR_FFI_CC_DISABLED` — no runtime C compilation from untrusted JS.
- **An untrusted checkout as cwd hijacks a trusted script**: its `bunfig.toml` `preload` runs first and its `tsconfig.json` `paths` rewrite even the script's relative imports (measured 1.4.4, 2026-10-26). Point `--config` and `--tsconfig-override` at empty files outside the checkout. A `tsconfig.bun-check.tsbuildinfo` in such a checkout is trusted by `bun check -i` too: pass `--force`.
- `globalThis.Bun`, `Bun.fetch` and `Bun.plugin` are non-writable; `Bun.fetch(file:URL).blob()` reads a file without going through a replaced `Bun.file` or global `fetch`, so an in-process read guard is not a sandbox — enforce at the OS boundary (2026-10-27). `Bun.Glob` can silently return no-match under folded-wildcard backtracking; a deny matcher built on it must prove fail-closed behaviour (2026-10-20).
- A `bun compile` executable contains no JIT, and `Bun.ModuleGraph` is not a sandbox.

## TLS: what is verified by default

- `fetch()` verifies the certificate against the **URL host**, not a custom `Host` header; set `tls.servername` to verify an IP connection against another name.
- `fetch`, `WebSocket`, `Bun.connect`, `RedisClient` (`rediss://`) and `Bun.SQL` verify during the handshake, and name matching accepts only valid host names and canonical IPs (CVE-2026-48618). A mismatch rejects with `ERR_TLS_CERT_ALTNAME_INVALID` — for Redis on the first command.
- `tls.connect({ host, port })` without `servername` uses `host` for SNI and the identity check, so connecting by IP or `localhost` to a cert issued for another name fails, including through drivers like `pg`/`ioredis`. Pass the cert's name as `servername` (`tls.connect({ host: "10.0.0.12", port: 5432, ca, servername: "db.internal" })`), or `checkServerIdentity: () => undefined` when trusting by CA alone.
- `Bun.connect({ tls })`, `socket.upgradeTLS()` and `Bun.listen()` with `requestCert: true` default to `rejectUnauthorized: true`. A self-signed dev server with no `ca` does NOT throw: the `handshake` handler runs with `socket.authorized === false`, writes return `-1`, and the socket closes without data. Pass the CA in `tls`, or `rejectUnauthorized: false`.
- Servers (`Bun.serve`, `Bun.listen`, `node:tls`) request a client certificate only with `requestCert: true`; `ca` alone does not — for mTLS set both. Unverified client certs are rejected unless `rejectUnauthorized` is literally `false`.
- `tls.checkServerIdentity` in `fetch()` runs BEFORE anything is sent and again on each redirect hop: a pinned cert must accept every hop, or use `redirect: "manual"`.
- `Bun.SQL` treats `tls: Bun.file("ca.pem")` as `verify-full`, and a `tls.checkServerIdentity` upgrades any weaker `sslmode`. A managed Postgres behind a TLS-terminating proxy reports SSL on the server while the client link is plain — demand TLS on the client with an explicit `tls` option (2026-10-03). `Bun.SQL` reads `PGPASSWORD`/`MYSQL_PASSWORD` or the URL, never `PASSWORD`.
- `--use-system-ca` / `NODE_USE_SYSTEM_CA=1` imports the OS store for fetch/WebSocket (also compiled binaries via `--compile-exec-argv` or the env at spawn), but it widens trust unsafely on all three OSes (Windows ignores Disallowed, macOS falls back to BasicX509, Linux sweeps deselected CAs); prefer an explicit `ca` or `NODE_EXTRA_CA_CERTS`, which must be set before the process starts (measured 1.4.4, 2026-10-26).
- `[1.5]` `tls.setDefaultCACertificates()` also applies to `fetch()`, `WebSocket`, `Bun.connect()` and `Bun.SQL`; `ca: []` trusts NO certificate (leave the option out for the default roots); `Bun.connect({ tls: {} })` connects with TLS; `Bun.connect()` and `net.connect()` report the real errno (`ENETUNREACH`) where they said `ECONNREFUSED`, so re-check retry conditions.
- Custom root certificates are validated more strictly since 1.4.5, so some legacy ones are rejected, and seven roots left the bundle across 1.4.x and 1.5 (Entrust Root Certification Authority, ePKI, Atos TrustedRoot 2011, SecureSign Root CA12, three emSign roots).

## Also

- `Bun.serve` answers malformed `Content-Length` / `Transfer-Encoding` / chunked framing with `400` and closes, without calling your `fetch` handler or logging. Browsers, curl and proxies never send these: fix the hand-written client.
- `github:`/URL dependencies and `bun create` templates skip tar entries that would land outside the package directory; a post-upgrade `Cannot find module` for such a package usually means a symlink pointing outside it.
- Registry credentials stay scoped to their configured host: never sent cross-origin, never downgraded to `http://`, never printed in errors or verbose output.
- `fetch()` rejects a `Content-Length` that disagrees with a streamed body, chunked bodies with bare-LF line endings, and `file://host/path` with a non-local host.
- Secrets in a session: a child spawned without `env` inherits the STARTUP environment including every secret set at startup — pass an explicit minimal `env` to any child that must not see one; `delete process.env.X` does not reach such children (2026-10-20/22). Low file descriptors are not free under Bun: hand a secret to a child over stdin or a documented high fd (2026-10-19). `Bun.secrets` keeps tokens in the OS keychain (see [session-recipes](session-recipes.md)).
- Advisories: <https://github.com/oven-sh/bun/security/advisories>.
