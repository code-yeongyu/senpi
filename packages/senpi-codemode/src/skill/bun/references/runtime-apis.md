# Runtime builtins

Every API here ships inside the Bun binary: no install step, no native build, no lockfile entry. `[1.5]` marks what needs Bun 1.5.0. Shell, spawn, PTY, secrets, files and the measurement helpers live in [session-recipes](session-recipes.md).

## Bun.Image — image processing (replaces sharp)

Docs: <https://bun.com/docs/runtime/image>

```ts
await Bun.file("photo.jpg")
  .image()
  .resize(1024, 1024, { fit: "inside" })
  .rotate(90)
  .webp({ quality: 85 })
  .write("thumb.webp");

// Stream straight into a Response
return new Response(new Bun.Image(upload).resize(200).jpeg());
```

JPEG, PNG, WebP, GIF, BMP everywhere; HEIC, AVIF, TIFF on macOS and Windows. The API mirrors sharp. `jpeg({ maxBytes })` lowers the quality to fit a size limit `[1.5]`; the same PNG or WebP can encode to different bytes on 1.5, so update byte-level snapshots.

## Bun.WebView — headless browser (replaces puppeteer for scraping/screenshots)

Docs: <https://bun.com/docs/runtime/webview>

```ts
await using view = new Bun.WebView({ width: 800, height: 600 });
await view.navigate("https://bun.sh");
await view.click("a[href='/docs']");
const title = await view.evaluate("document.title");
await Bun.write("page.png", await view.screenshot());
```

- macOS: system WebKit, nothing to install. macOS/Linux/Windows: can drive installed Chrome/Chromium/Edge.
- In the eval js kernel, Chrome-backed views (the default off macOS, or `backend: "chrome"`) are served by the process main thread; the API is the same, a constructor error surfaces on the first awaited call, and `Bun.WebView.closeAll()` closes only this kernel's views. A kernel reset closes every view the kernel left open.
- **One JS thread per process.** The WebKit backend is a process-wide client bound to the first thread that creates a view; a second thread (a Worker, a kernel worker) using it corrupts the JSC heap (omo SIGSEGV, 2026-10-29). The first Chrome-backed navigation (CDP target attach) is what blows a cell deadline, not Chrome startup — size test and cell timeouts so the inner one fires first (2026-09-28).
- Prefer `view.screenshot()` over `chrome --headless --screenshot`, which hung as an orphan on macOS (2026-10-19). Backend choice changes `Secure` cookie behaviour on loopback (2026-10-07).
- Clicks/scrolls are trusted user input (`event.isTrusted === true`); screenshots are `Blob`s; `.cdp(method, params?)` sends raw Chrome DevTools Protocol.

## Bun.markdown — Markdown parser (replaces marked)

Docs: <https://bun.com/docs/runtime/markdown>

```ts
const html = Bun.markdown.html("# Hello **world**");   // HTML string
const el = Bun.markdown.react(readme);                  // React elements; swap components per tag
const ansi = Bun.markdown.ansi("# Hi\n\n**bold**");     // terminal-ready ANSI (what `bun ./README.md` prints)
Bun.markdown.render(src, { heading: (children, { level }) => … });   // callback per element for any other target
```

- GFM tables, strikethrough, task lists, autolinks. `.md` is a bundler loader. Linear time on adversarial input.
- **HTML output is NOT sanitized** — raw HTML, event handlers, `javascript:` hrefs pass through. Sanitize before serving user content.

## Bun.diff — text diffs and patches (replaces diff) `[1.5]`

Docs: <https://bun.com/docs/runtime/diff>

```ts
import { diff } from "bun";
const patch = diff.createPatch("a\nb\n", "a\nc\n", { oldFileName: "file.txt" });   // unified diff text
diff.applyPatch("a\nb\n", patch);                  // "a\nc\n"
diff.words("the quick fox", "the slow fox");       // also lines, chars, arrays, hunks, parsePatch
```

Results have the same shape as the npm `diff` package. `applyPatch` still applies when the lines moved, the line endings differ or the patch sits in a Markdown fence; otherwise it throws `ERR_PATCH_DOES_NOT_APPLY` naming the hunk and the line it expected.

## Bun.cron() — scheduled jobs (replaces node-cron)

Docs: <https://bun.com/docs/runtime/cron>

```ts
// OS-level job: crontab (Linux), launchd (macOS), Task Scheduler (Windows)
await Bun.cron("./worker.ts", "30 2 * * MON", "weekly-report");
// worker.ts exports: export default { async scheduled(controller) { ... } }  // Cloudflare Workers shape

// In-process job on the event loop, no system cron
using job = Bun.cron("*/5 * * * *", async () => { await cleanupTempFiles(); });
job.unref(); job.stop();  // or let `using` dispose

Bun.cron.parse("*/15 * * * *"); // → next matching Date
```

5-field syntax incl. named days and `@daily`. Jobs never overlap. `parse()` and in-process schedules use LOCAL time: pass `{ tz: "UTC" }` for UTC.

## bun run --parallel — concurrent scripts (replaces concurrently, npm-run-all)

```bash
bun run --parallel build test                        # named scripts concurrently
bun run --parallel "build:*"                         # glob-matched
bun run --parallel --filter '*' build                # every workspace package
bun run --parallel --no-exit-on-error --filter '*' test   # keep going past failures
```

Output lines are prefixed with the script name (`package:script` under `--filter`); pre/post hooks stay ordered; `--sequential` runs one at a time with the same prefixing. `bun run --filter` prints all of the output: `--elide-lines` shortens it.

## bun:ffi

`dlopen("libhash.so", { hash: { args: ["buffer", "buffer_length"], returns: "cstring" } })`: `buffer_length` passes a TypedArray's length with its pointer; `cstring` returns are plain strings (`NULL` → `null`), and `new CString(ptr)` has no `.ptr`, so keep the original pointer to free it. Docs: <https://bun.com/docs/runtime/ffi>

## Data format parsers and archives

| API | Replaces | Notes |
|---|---|---|
| `Bun.JSON5.parse()/stringify()`, `Bun.JSONL.parse()` / streaming `parseChunk()`, `Bun.JSONC.parse()` | json5, ndjson, jsonc-parser | `.json5` files import directly; JSONC is the tsconfig parser and throws `SyntaxError` on invalid input |
| `Bun.XML.parse()/stringify()` | fast-xml-parser, xml2js | `.xml` imports return the parsed document, not a path |
| `Bun.TOML.parse()/stringify()` | @iarna/toml | TOML v1.1.0, strict — an unquoted string throws `SyntaxError` |
| `Bun.YAML.parse()` | js-yaml | YAML 1.2: `yes/no/on/off` are strings, not booleans |
| `new Bun.Archive(files \| bytes)` | tar, adm-zip | tarballs off the main thread; `extract()`/`files()` reject on a truncated archive. `[1.5]` zip: `new Bun.Archive({ "a.txt": "hi", "logo.png": Bun.file("logo.png") }, { format: "zip" })` then `Bun.write("site.zip", archive)`; reading detects the format (`password`, `encoding` for encrypted or non-UTF-8 zips); `Bun.Archive.write("a.zip", files)` writes a zip, and extracting a tarball keeps permissions and mtimes — docs <https://bun.com/docs/runtime/archive> |
| `new HTMLRewriter().on("a[href]", { element(el) { el.getAttribute("href") } }).transform(html \| response)` | cheerio, jsdom (scraping) | streaming CSS-selector handlers: `element`, `text`, `comments`, `onDocument`; rewrites `Response` bodies in flight — docs <https://bun.com/docs/runtime/html-rewriter> |
| `new Bun.Glob("**/!(*.test).ts").scan({ cwd, dot, onlyFiles })` | fast-glob, minimatch | async iterator of matches; `.match(path)`; extglob and `{1..3}` ranges, so a literal `(` in a pattern needs `[(]` |

## Terminal text, hashing, ids, versions, compression

Docs: <https://bun.com/docs/runtime/utils>, <https://bun.com/docs/runtime/hashing>

```ts
Bun.stringWidth(s); Bun.sliceAnsi(s, 0, 20); Bun.wrapAnsi(s, 80); Bun.stripANSI(s);   // by terminal column, ANSI and grapheme aware
Bun.inspect.table([{ a: 1, b: 2 }]);                // box-drawn table string, like console.table
Bun.hash("data");                                   // fast non-crypto hash (wyhash), returns a bigint
new Bun.CryptoHasher("sha256").update(buf).digest("hex");
await Bun.password.hash(pw); await Bun.password.verify(pw, hash); // argon2id by default
Bun.randomUUIDv7(); Bun.semver.satisfies("1.5.0", "^1.4.0"); Bun.semver.order("1.4.4", "1.5.0"); // time-ordered UUID; true; -1
Bun.deepEquals(a, b); Bun.gzipSync(bytes); Bun.gunzipSync(gz); Bun.zstdCompressSync(bytes); Bun.which("gh"); // which: absolute path or null
```

Hashing a `Bun.file()` or S3 file throws `TypeError`: read the bytes first. On 1.5 compressed output decompresses to the same data but has different bytes, so stored hashes of gzip/brotli/zstd output (and the shasum from `bun pm pack`) change.

## Databases and object storage

Docs: <https://bun.com/docs/runtime/sql>, <https://bun.com/docs/runtime/sqlite>, <https://bun.com/docs/runtime/redis>, <https://bun.com/docs/runtime/s3>

```ts
import { SQL } from "bun";
const sql = new SQL({ transform: SQL.camel });                 // first_name <-> firstName both ways
const rows = await sql`SELECT * FROM users WHERE id = ANY(${[1, 2, 3]})`;   // JS arrays bind to PG arrays
await Bun.file("users.csv").stream().pipeTo(sql`COPY users FROM STDIN (FORMAT csv)`.writable());   // flat RSS
const q = sql`SELECT pg_sleep(30)`.execute(); setTimeout(() => q.cancel(), 100);                  // real server-side cancel

import { Database } from "bun:sqlite";
const db = new Database(":memory:");
db.function("add2", (a, b) => a + b);  db.aggregate("sum_all", { start: 0, step: (t, v) => t + v });   // UDFs
db.onInsert = (db, table, rowid) => {};   // update hooks
db.query("SELECT title FROM movies").as(Movie).all();   // rows as class instances; .serialize()/Database.deserialize() for in-memory copies
```

- `Bun.SQL` speaks PostgreSQL, MySQL/MariaDB and SQLite with one API: `result.columns`/`result.statement`, `sql.json(value)`, `channelBinding`, libpq URL params, TCP keepalive; `bun --hot` reuses the pool. `db.run("a; b; c")` in `bun:sqlite` throws on the first statement that fails.
- **Session traps:** `sql.unsafe()` and plain `` sql`` `` queries are lazy — `expect(query).rejects` never starts them and the test hangs (2026-10-13); `await` or `.execute()` first. A Postgres behind a TLS-terminating proxy lies in `pg_stat_ssl`; demand TLS on the client (see [security](security.md)).
- `Bun.RedisClient` (`redis://`, `rediss://` with hostname verification): strings, hashes, sets, pub/sub, pipelining, auto-reconnect; replaces ioredis for the common path. `[1.5]`: `{ buffer: true }` returns stored bytes as a `Buffer`; after a reconnect the client reselects the database and resubscribes by itself, so do not call `subscribe()` from `onconnect`; `set(key, value, undefined, "NX")` throws where it used to drop the `NX`; a silent server is retried for almost 4 minutes — lower `maxRetries` to fail sooner.
- `Bun.S3Client` / `Bun.s3` / `fetch("s3://bucket/key")` / `Bun.file("s3://…")`: AWS S3, Cloudflare R2, GCS, MinIO, Spaces; presigned URLs, streaming multipart writes, static `S3Client.list/stat/delete`. **Measured on our R2 mirror:** `writer().end(error)` COMPLETED a truncated multipart upload on 1.4.2, a failed GET can end as an empty successful stream, and single-object PUT/DELETE returned `InternalError` where a hand-signed request succeeded (2026-10-08, 10-26) — verify size and hash after every S3 write, and abort on a zero-byte read of a non-empty object. Byte-equal copies can still lose HTTP metadata; copy headers explicitly. `[1.5]`: keys keep a trailing slash (`dir/` and `dir` are different objects), and an endpoint variable with no host throws `ERR_S3_INVALID_ENDPOINT` where it used to fall back to AWS.

## Everything else in the runtime

- **`Promise.allKeyed({ user: getUser(id), posts: getPosts(id) })`** `[1.5]`: results by name; `Promise.allSettledKeyed()` too.
- **Vite-style imports** `[1.5]`: `import.meta.glob("./pages/*.ts", { eager, import })`, `./logo.png?inline` (data URL), `./x.ts?worker`, `./add.wasm?init`, and `import source mod from "./add.wasm"` for a compiled `WebAssembly.Module`; a `.module.css` import gives its class names at runtime.
- **`Bun.ModuleGraph`** (experimental): run many instances of one app in one process, each with fresh module state, `require.cache`, timers and I/O; `graph.import()`, `graph.run(fn)`, `graph.dispose()` (closes its servers/sockets/children; not a security sandbox).
- **`URLPattern`** replaces path-to-regexp; **`Temporal`** is defined by default; **`crypto.argon2()`** matches Node, with `Bun.password.hash()` as the high-level API.
- **`CompressionStream` / `DecompressionStream`**: gzip, deflate, deflate-raw, brotli and zstd; `new CompressionStream("brotli", { level: 4 })` trades ratio for speed (brotli defaults to 11).
- **`Bun.spawn({ cgroup })`** places a child in a cgroup before it starts (Linux); **`process.on("memoryPressure")`** is the OS low-memory notification.
