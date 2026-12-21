# bun compile, bun build and Bun.build()

## bun compile — ahead-of-time native executable `[1.5]`

Docs: <https://bun.com/docs/compiler/aot>, what differs from `bun run`: <https://bun.com/docs/compiler/compatibility>

```bash
bun compile ./server.ts                   # type-checks with bun check, then writes ./server (hello world on Linux x64: 70.6 MB)
bun compile --trim ./cli.ts               # also drops the Bun and Node APIs the program never calls: 19.6 MB (Windows: only 76.5 → 66.8)
bun compile --no-compile-runtime ./a.ts   # writes only a.aot (0.6 MB); run it with: bun --aot-program-file ./a.aot
bun compile ./main.ts --explain           # lists the slow paths, worst first, with a fix for each
bun compile <package-name>                # compiles the CLI of an installed npm package
```

`Bun.build({ entrypoints, compile: { aot: true, outfile } })` is the API and `bun build --compile --aot` the long form; a `compile` script in package.json shadows the command unless you pass `--no-script`. No source is parsed and no JIT runs at startup, so cold starts and memory drop (Express: 78 → 22 ms, 88 → 53 MiB). Before you ship one:

- A type error fails the build and no file is written; plain `bun build --compile` does not type-check. It builds only for the platform you are on.
- It builds for production, and the executable reads no `.env` or `bunfig.toml`: `--compile-autoload-dotenv` / `--compile-autoload-bunfig` opt back in.
- `import()` loads only code that was in the build (`--aot-allow-code-from-disk` lifts that); files read through `node:fs` or `Bun.file()` are not included — embed them with `--asset`.
- Most builtin methods cannot be replaced and the module loader cannot be hooked: OpenTelemetry auto-instrumentation, macros and breakpoints do not work.
- A trimmed API throws `ERR_FEATURE_REMOVED` with the way to keep it; `--explain=trim` shows what stayed and why.
- A `.aot` file needs the same Bun version to build and to run, and it runs as the `bun` process: macOS permissions granted to `bun` still apply, where a standalone executable is a new path that has none (2026-12-19).
- A warmed-up JIT still wins on untyped code, `eval` and `new Function` (compiled Express is 11% slower after warm-up, Fastify 20%): build with `--no-aot` to compare.
- `bun test --aot`, `bun check --aot` and `bun run --aot` reuse the compiler; `--aot-order` lays the executable out from a recorded startup (Linux).

## Compiled-binary rules learned in production (omo ships one)

- **`bun` inside a compiled binary can be the binary itself.** Bun Shell resolves `bun` to `process.execPath` when PATH has no bun; in a `--compile` app that re-runs the app's own entry (argv `["bun", "/$bunfs/root/..."]`), which booted a phantom agent turn (omo#9362). `BUN_BE_BUN=1` makes a compiled executable behave as plain bun, but it propagates to grandchildren; senpi appends a real bun shim to PATH instead. `Bun.spawn(["bun"])` does not fall back (ENOENT).
- `child_process.fork("./worker.js")` in a compiled executable runs that file `[1.5]`; before 1.5 it started the program again. `fork(process.argv[1])` starts the program again on purpose.
- Worker threads do not see main-thread `process.env` writes — env for a kernel worker must travel explicitly.
- `bun:ffi` `cc()` cannot compile a `.c` file embedded in `$bunfs`; avoid runtime C compilation in shipped binaries (2026-10-26).
- `bun build --compile` binaries ignore `NODE_COMPILE_CACHE` and do not auto-load `tsconfig.json`/`package.json` from the cwd (`--compile-autoload-tsconfig` / `--compile-autoload-package-json` opt back in); they do still auto-load `.env` and `bunfig.toml`.
- `--compile-exec-argv="--disallow-code-generation-from-strings=strict"` bakes runtime flags into the binary; `BUN_OPTIONS` at launch can raise but not lower them.
- The same hello world is 161 MB with `bun build --compile` on 1.5.0; `--trim` there removes only the `bun` command line.

## bun build builds for production `[1.5]`

- `process.env.NODE_ENV` is inlined as `"production"` whatever the variable says, also under `--watch`; pass `--development` (`development: true`) for a development build. Minifying stays opt-in. `--react-fast-refresh` and `"jsx": "react-jsxdev"` need the development build.
- `--env` inlines values from `.env.production` even with `NODE_ENV=test`: pick the file with `--env-file` and the mode with `--define`. A `--define` wins over a variable `--env` inlines.
- `bun build` refuses to overwrite an input file without `--allow-overwrite`; bundle output is printed differently, so content hashes in file names change.
- A bundled `import * as ns` object is read-only: assigning through it throws in strict mode (`--deprecated-namespace-object-setters` restores the old silence for now).
- CSS targets Chrome 111, Firefox 114 and Safari 16.4; `--css-target chrome80,safari14` (`cssTarget`) for older browsers.

## Libraries: `--dts` and `--library` `[1.5]`

```bash
bun build ./src/index.ts --outdir ./dist --dts   # index.js, one .d.ts per source file the entry reaches, and index.aot.ts
bun build --library                              # the same, plus dist/package.json with exports, types and files filled in
cd dist && bun publish
```

`--dts` type-checks first (a type error fails the build), needs `--outdir` and cannot be combined with `--compile`; the declarations match `tsc --declaration` for the files the entry reaches. `--format=cjs` builds CommonJS; `Bun.build({ dts: true })`.

## Loaders, options and plugins `[1.5]`

- `import font from "./font.woff2" with { type: "bytes" }` gives a `Uint8Array`. New loaders: `binary`, `base64`, `dataurl`, `copy`, `empty`, `local-css`, `global-css` (`--loader .svg:dataurl`).
- Entry points can be globs: `bun build "./pages/**/*.ts" --outdir dist`. `import.meta.glob("./pages/*.ts")` works in `bun run`, `bun test`, `bun build` and the dev server.
- `--drop-labels=DEV`, `--legal-comments`, `--keep-names` (kept when minifying too; bundles grow 11-12%), `--input-sourcemaps` (follow the maps of already-compiled inputs).
- Plugins: `build.resolve()` calls Bun's resolver; `pluginData` travels from `onResolve` to `onLoad`; `resolveDir` lets a virtual module use relative imports; returning `errors` fails the build. `onResolve({ namespace })` matches the IMPORTER's namespace, as in esbuild: leave `namespace` out to see every import.
- Macros run on their own thread and never see the program's globals, plugins or `process.env` changes: pass what they need as arguments.

## Smaller output

- `--splitting`: chunks that always load together are merged, `--min-chunk-size=16384` folds tiny ones, browser builds get `<link rel="modulepreload">` (`--no-module-preload`); with `--target bun` a `require()`d ES module becomes a lazy chunk (`--no-split-require`).
- `optimizeImports: ["antd", "@mui/material"]` skips the files behind barrel names you did not import; automatic for packages with `"sideEffects": false`.
- `[hash9]`…`[hash13]` in `naming` widens chunk hashes; `metafile.inputs[*].entryPoint` names the file behind a split `import()`.
- `Bun.build({ check: true })` / `bun build --check` type-checks first and writes nothing on a type error.

## Compile-time feature flags: bun:bundle

```ts
import { feature } from "bun:bundle";
if (feature("SUPER_SECRET")) { console.log("enabled"); }
// bun build --feature=SUPER_SECRET index.ts   (also works in bun run and bun test)
// Bun.build({ features: ["SUPER_SECRET"] })
```

Becomes `true`/`false` at build time; the dead branch is removed.

## In-memory files

`Bun.build({ entrypoints: ["/app/index.ts"], files: { "/app/index.ts": source, "/app/greet.ts": other } })` takes strings, Blobs or TypedArrays; virtual paths override disk. Use it for codegen and for stubbing modules in tests.

## JIT executables: `--asset`, bytecode, single-file HTML

```bash
bun build ./build/index.js --compile --asset ./build/client --asset ./build/prerendered --outfile server
bun build --compile --bytecode ./cli.ts --outfile myapp
BUN_BYTECODE_ORDER_OUT=myapp.order ./myapp --help        # run it the way users do; the profile is written on exit
bun build --compile --bytecode --bytecode-order=myapp.order ./cli.ts --outfile myapp   # cold start 1.01 s → 0.53 s on a large CLI
bun build ./index.html --compile --target=browser --outdir=dist   # one index.html with every script, stylesheet and asset inlined
```

- `--asset` keeps original filenames and `path.join(import.meta.dir, ...)` works; `node:fs` treats `/$bunfs/` as a real tree (`existsSync`, recursive `readdirSync`), so a static-file server runs unmodified inside the binary.
- `--bytecode --format=esm` (requires `--compile`) allows top-level await, `import.meta`, dynamic imports and code splitting; bytecode is about 3x the source size, identical on every platform, so cross-compiling with `--bytecode` works.

## Also

- `metafile: true` returns `result.metafile.inputs/outputs` in esbuild's format; `--metafile-md=analysis.md` writes the bundle report as Markdown (largest modules, per-entry breakdowns, dependency chains).
- `reactCompiler: true` / `--react-compiler` runs React's auto-memoization compiler inside Bun's parser, no Babel round-trip.
- Standard TC39 decorators are active when `experimentalDecorators` is off in tsconfig.
- JSX options passed in `bunfig.toml`, `--jsx-*` flags or `Bun.build()` override `tsconfig.json` `[1.5]`; before 1.5 tsconfig won.
