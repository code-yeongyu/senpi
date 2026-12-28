# SQLite durable store for Bun

`@earendil-works/pi-storage-sqlite-bun` is private and source-only (Bun `>=1.4.0`). `src/index.ts` exports `createBunSqliteMedia` and the media types. Keep its reference to `src/bun-sqlite.d.ts` so consumers see the `bun:sqlite` declarations. The [Node session repository](../sqlite-node/AGENTS.md) uses a different schema and test runner.

## Ownership and durability

- `src/media.ts` tracks connections by resolved medium directory. Multiple opens share `store.sqlite`. Close each database and release its held file before removing the directory, including handles from abandoned stores.
- `src/sqlite-file.ts` opens `bun:sqlite`, configures WAL and `synchronous = FULL`, checks the schema version and prepares statements.
- `src/store.ts` implements `openSqliteStore`. A claim must match the stored epoch and advance it by exactly one. Keep the ownership check inside the same immediate transaction as the writes. Snapshot imports also require an owner epoch above the source epoch.
- Both `commit` and `commitSync` use the same synchronous write path. Call `adopt` only after the transaction is durable. Preserve the `before`, `write` and `durable` fault injection points so tests can distinguish a rolled-back batch from a committed one.

## Verification

From this package, `bun run test` invokes the repository wrapper with `bun test --isolate`. `bun run build` does nothing and produces no `dist/` tree.

- `test/durable-store-conformance.test.ts`: store conformance, synchronous commits and process death during writes.
- `test/co-bound-session.test.ts`: two processes writing a session on one medium.
- `test/win32-sim.test.ts`: file handle lifetime under Windows deletion rules.
