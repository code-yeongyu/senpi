# crates/senpi-grep

`senpi-grep` is the Rust/N-API native grep implementation consumed by `packages/coding-agent` and bundled into Senpi binaries.

## STRUCTURE

```text
src/lib.rs              N-API exports and ABI marker
src/options.rs          Request, result and error types
src/matcher.rs          Regex compilation and unsupported-pattern errors
src/walk.rs             Candidate files, globs and deduplication
src/search/             Search pass, bounded reads and result sink
src/cancel.rs, src/abort_signal.rs  Deadline and JavaScript abort handling
src/tests/              In-crate tests
index.js, index.d.ts    Generated Node loader and types
```

## ABI CONTRACT

- `NATIVE_GREP_ABI_VERSION` in the TypeScript loader (`packages/coding-agent/src/core/tools/grep/native-loader.ts`), the Rust constant in `src/lib.rs` and the exported `__senpiGrepAbi<N>` marker must agree.
- ABI versioning is intentionally separate from CalVer. Change it only for an incompatible native contract and update both crate and loader tests.
- `index.js` and `index.d.ts` are NAPI-RS-generated loader output; never hand-edit them. Regenerate with `npm exec --yes --package @napi-rs/cli@3.7.2 -- napi build --platform` from `crates/senpi-grep`. CI builds with 3.7.2, not with the newer CLI in this crate's `package.json`.
- Keep the six targets declared in `package.json` aligned when changing exports or build paths. Grep prebuilds are never tracked in git (`crates/senpi-grep/*.node` and `packages/coding-agent/native/prebuilds/`); release builds come from `.github/workflows/native-prebuilds.yml`.

## VALIDATION

- Run `cargo test -p senpi-grep --locked` from the repository root.
- After native changes, run `node scripts/build-native-grep-local.mjs` from the repository root. It builds the release addon and stages it under the host name the loader looks for; a plain `napi build` on Linux or Windows leaves a name the loader does not probe.
