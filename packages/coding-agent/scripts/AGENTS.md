# packages/coding-agent/scripts

Developer tooling for the coding-agent package: vendoring upstream extension packages, benchmarks, heap analysis, protocol fixture generators, legacy session migration, and native RPC QA.

## STRUCTURE

```text
sync-builtin-extensions.mjs      Record upstream versions of vendored builtins; copy DIR_SYNCS packages
vendor-transform.mjs             Shared import-rewrite transform used by vendoring
bench-reload.mjs                 DefaultResourceLoader.reload() benchmark vs synthetic extensions
bench-open-session.ts            Warm-engine `open_session` benchmark against a real host and local mock
heap-snapshot-analyze.ts         Retained sizes and diffs of V8 `.heapsnapshot` files
fragment-record-*.ts             Generator for the shared fragment-record fixtures
rpc-inbound-samples.ts           Generator for one sample record per inbound RPC method
migrate-sessions.sh              Legacy one-off: ~/.pi/agent/*.jsonl -> session dirs (v0.30.0 bug)
qa-rpc-socket/                   Native RPC lifecycle and socket QA
qa-shared/lib/                   Shared QA environment, cleanup, model fixtures and reporting
```

## WHERE TO LOOK

| Task | First choice |
|---|---|
| Update a vendored builtin | `sync-builtin-extensions.mjs` + `vendor-transform.mjs` |
| Diagnose reload slowness | `bench-reload.mjs` (`--ext-count/--runs/--procs/--out`) |
| Run transport QA | `qa-rpc-socket/run.mjs` |

## CONVENTIONS

- Vendoring source root defaults to sibling `../pi-extensions`; override with `SENPI_BUILTIN_EXTENSIONS_SOURCE`.
- `DIR_SYNCS` is for packages whose senpi adaptation the mechanical transform fully captures; it is empty today. `MANUAL_PACKAGES` lists diverged copies: the script only records their upstream version in `external-versions.json`, and you port behavior by hand.
- The fragment-record and inbound-sample fixtures under `docs/engine-socket/fixtures/` are generated. Regenerate with `node packages/coding-agent/scripts/fragment-record-fixtures.ts --write` or `node packages/coding-agent/scripts/rpc-inbound-samples.ts --write`; tests compare the committed bytes.
- `vendor-transform.mjs` owns the rewrite rules (drop published `.js` suffixes, `@mariozechner`/`@earendil-works` scope mapping, depth-relative core imports, Theme exception). Only transforms expressible there belong in `DIR_SYNCS`.
- `bench-reload.mjs` always uses an isolated temporary agent dir and probes via `node --import tsx` (same jiti path as `test/resource-loader.test.ts`); never touches real `~/.senpi`.

## ANTI-PATTERNS

- Re-copying a `MANUAL_PACKAGES` builtin — it clobbers hand-maintained divergence.
- Hand-editing a builtin listed in `DIR_SYNCS`: the next sync overwrites it. Extend the transform, or move the package to `MANUAL_PACKAGES`.
- Running `bench-reload.mjs` against the real agent directory.
