# packages/client

`@earendil-works/pi-client` connects remote sessions to [Chord](../chord/AGENTS.md) services over the [framed protocol](../protocol/AGENTS.md). Keep `src/index.ts` runtime-neutral. Import the Node Unix socket transport from `./unix` (`src/unix.ts`), not the root barrel.

## Connection and requests

- `src/transport.ts`: a `ByteTransportFactory` supplies a fresh connected transport. Preserve send order, make `close()` idempotent and report exactly one terminal event (`onClose` or `onError`).
- `src/connection.ts`: send `hello` with `PROTOCOL_VERSION` first. Check the server hello against the expected server ID before marking the connection ready. Keep `maxFrameLength` consistent with the server.
- `src/client.ts`: pass an explicit target to `Client.request(target, call)` or `serviceCatalogue(target)`. Use the server's `attachment` messages for the current session route. `createClientServiceTransport` adapts the client to Chord.
- Disconnect clears the hello, attachment and service listeners and rejects pending requests. Call `reconnect()` explicitly and subscribe again. Do not add a background retry loop. See `src/errors.ts` for `DisconnectedError`, `ClientDisposedError` and `ServerError`.

## Subscription ordering

`Client.subscribeService` registers the listener before sending the request. It buffers early wire updates until the Chord decoder loads the snapshot. Apply the returned `snapshot` before calling `start()` to release decoded updates in order. Keep asynchronous deliveries serialized. `dispose()` removes the listener and sends an unsubscribe only while connected to a current target. Exercise these races in `test/client.test.ts`.

## Materializers

Start with `src/materializer.ts` for transaction boundaries, `src/materializer-wire.ts` for parsing and `src/materializer-memory.ts` for the reference adapter. Reuse `./materializer-test-kit` (`src/materializer-test-kit.ts`) for adapter conformance. Recovery advice lives in `src/recovery-repair.ts`.

## Verification

Run `bun run build:offline` at the repository root on a fresh checkout. The build uses protocol declarations from `../protocol/dist/`; Vitest aliases the protocol to source. From this package run `bun run build`, `bun run typecheck` (tests) and `bun run test` (Bun-hosted Vitest, already in run mode).
