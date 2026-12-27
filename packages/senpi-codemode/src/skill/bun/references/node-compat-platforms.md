# Node.js compatibility & platforms

Live tracker: <https://bun.com/node-test-suite>. Bun 1.5.0 reports Node.js 26.12.1 (1.4.4: 26.3.0); `NODE_MODULE_VERSION` is 147 on both, so native addons built for 1.4 load on 1.5.

## Packages Bun replaces with its own implementation (even when installed)

`undici` (its `fetch`/`Request`/`Response`/`WebSocket` are Bun's; `request()` calls Bun's fetch), `node-fetch`, `isomorphic-fetch`, `@vercel/fetch`, `ws` (a port of ws 8.22.0 on native sockets), `utf-8-validate`, `abort-controller`, and Next.js's compiled copies of them. A `undici.install()` in a bundle once stalled every SSE stream (senpi#1890) — do not shim what Bun already owns.

## Semantics that differ from Node and bit our tests

- `process.on("uncaughtExceptionMonitor")` is NOT emitted for an unhandled rejection (Node emits it with origin `unhandledRejection`); a monitor-only crash hook misses rejections (2026-10-03). In `bun test`, an unhandled rejection fails the running test before any `process.on("unhandledRejection")` handler sees it (2026-09-30).
- `fs.rm` / `rmSync` parse but ignore `maxRetries`/`retryDelay` — Windows EBUSY teardown needs an explicit retry loop (2026-09-27).
- `bun -eCODE` keeps the glued code in `process.execArgv`; re-spawning a host with the caller's execArgv replays it — strip `-e*`/`-p*` first (2026-10-03).
- macOS: a recursive `fs.watch(dir)` fired 1 event for 20 cross-process appends; watch the file itself once it exists (2026-10-30).

## 1.5 moved these closer to Node — code written around the old behavior breaks

- `req.socket` is a real `net.Socket` / `tls.TLSSocket`: `req.socket.address()` is the SERVER's address (`remoteAddress` for the client), `encrypted` is `undefined` on a plain connection, and `https.Server` extends `tls.Server`, so it is no longer `instanceof http.Server`.
- `socket.destroy()` emits `'close'` without `'end'`; clean up on `'close'`.
- `listen("")` throws `ERR_SOCKET_BAD_PORT`, so `listen(process.env.PORT)` fails when `PORT` is set but empty; `listen(null)` on an HTTP server picks a free port instead of 3000 or `$PORT`.
- Servers wait 60 s for request headers and 120 s for a TLS handshake (about 12 s before): set `headersTimeout` / `handshakeTimeout`.
- The `"module-sync"` export condition is honored, so some packages load a different file: `require("react-router")` v7 returns its ES module.
- Built-in modules no longer use globals you replace: patching `setTimeout` does not change timeouts inside `node:net`, `node:http` or `node:child_process`.
- `os.userInfo()` reads the system user database, not `$USER`/`$HOME`/`$SHELL`.
- `node:dns`: an empty answer is `ENODATA` (was `ENOTFOUND`), errors are named `Error`, and the record type must be uppercase (`dns.resolve(name, "a")` throws).
- On macOS and Linux `\` is part of a file name: `require("./sub\\x.js")` no longer finds `sub/x.js`.
- `Intl` output follows CLDR 49 on Linux and Windows — `toLocaleDateString("ko")` prints `1970/1/1`, not `1970. 1. 1.` — and many of Bun's own error messages were reworded: update snapshots and any code that matches message text.

## Platforms

- Windows `[1.5]`: Bun no longer uses libuv. Native addons get the same libuv subset as Linux and macOS, so `zeromq` 6, `deasync` and koffi's poll API stop working; `fs.watch()` can report two or three events for one save; an asynchronous write not awaited before `process.exit()` can be lost; a burst of IPC messages is slower.
- Linux: glibc 2.17 and kernel 3.10 are the minimum; as PID 1 Bun exits with `128 + signal` on `docker stop`. `oven/bun:alpine` is Alpine 3.24 — `bun install --libc musl` when the image's `node_modules` are built elsewhere.
- Native builds exist for Windows ARM64, FreeBSD x86_64/aarch64 (built against 14.4) and, experimentally, Android.
