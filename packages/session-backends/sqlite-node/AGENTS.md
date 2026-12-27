# SQLite session repository for Node

`@earendil-works/pi-storage-sqlite-node` is a private package for Node `>=22.19.0`. It implements agent-core sessions on `node:sqlite`. The sibling `sqlite-bun` package implements the durable store instead.

## Where to look

- `src/index.ts` wraps `DatabaseSync` with `wrapNodeSqliteDatabase` and exposes `createNodeSqliteFactory`. Transaction callbacks run under `BEGIN IMMEDIATE` and must be synchronous. Returning a promise throws `TypeError`. A rollback failure must not mask the original error.
- `src/sqlite/repo.ts` owns `SqliteSessionRepo` (create, open, list, delete and fork). `SqliteOpenSession` in `src/sqlite/session.ts` rejects new work once close starts and waits for admitted operations to settle.
- `src/sqlite/storage.ts` implements `SqliteStorage`. Follow its imports into `src/sqlite/session/` for row codecs, branch entries, sequences, stats, usage and values. `src/sqlite/sql.ts` provides the tagged SQL helper.

## Schema, build and tests

`applyInitialSchema` in `src/sqlite/migrations.ts` reads only `src/sqlite/migrations/001_initial.sql`. Adding another SQL file does not make it run. Update the loader and test existing databases when changing the migration sequence.

On a fresh checkout, build the workspaces from the repository root with `bun run build:offline`. For subsequent changes, run these from this package:

- `bun run build` compiles with `tsc` and runs `scripts/copy-migrations.mjs`. Check that the SQL files land in `dist/sqlite/migrations/` beside the compiled loader.
- `bun run test` runs Vitest through the repository test wrapper. Start with `test/adapter.test.ts` for transactions and `test/close-hardening.test.ts` for the close boundary.
