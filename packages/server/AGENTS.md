# packages/server

`@code-yeongyu/senpi-server` is an experimental private package. It is a
transport-neutral protocol server built on `@earendil-works/pi-protocol` and
`@earendil-works/chord`. Applications provide a `ServerHost`; listeners provide
already-authorized byte connections. Node `>=22.19.0`.

## STRUCTURE

```text
src/index.ts             Public barrel for errors, listener, server, and types
src/server.ts            Server lifecycle, hello handshake, framing, dispatch, shutdown
src/session-router.ts    Session acquisition, client attachments, routed calls, and cleanup
src/connection.ts        ByteConnection, handlers, and connection-stage state
src/listener.ts          ServerListener interface (start/close, accept)
src/errors.ts            Public server and routing errors
src/types.ts             Server options, host capabilities, session handles, and attachments
src/transports/unix/     Unix listener, socket lifecycle, address, and presets
src/testing/             Test host, server, client, and wire-channel helpers
```

Package exports are `.` (core), `./testing`, and `./unix`.

## INVARIANTS

- Transports are byte-level only. `ByteConnection` supplies an ordered byte sink;
  framing, hello handling, protocol-version checks, request dispatch, and final
  protocol errors belong to `Server` in `src/server.ts`.
- Handshake is bounded by a 5-second default timeout and validates the supported
  protocol version before requests are dispatched.
- Listener implementations perform any transport-specific authorization before
  passing a connection to `Server`; the core does not perform token-string
  authentication.
- Connection stages progress `awaitingHello -> handshaking -> ready -> closing ->
  closed`; requests are accepted only after the connection is ready, and terminal
  connections reject or ignore further work.
- `SessionRouter` owns routed session lifecycle: it serializes operations per
  client, tracks attachments and in-flight calls, releases attachments on
  detach/disconnect, shares concurrent acquisition, and closes routed sessions
  during server shutdown.
- Session cleanup is idempotent at the server level. Shutdown waits for in-flight
  client operations and session acquisition, releases attachments, closes hosted
  session handles, and reports aggregate cleanup failures.
- Keep service-call and subscription decoding/encoding at the `Server`/Chord
  boundary exhaustive; preserve protocol validation and bounded error conversion.
- Tests use native Bun with per-file isolation through the package test script.

## WHERE TO LOOK

| Task | Path |
|---|---|
| Handshake, framing, dispatch, and shutdown | `src/server.ts` |
| Connection state and terminal checks | `src/connection.ts` |
| Session acquisition, attachment, disconnect, and cleanup | `src/session-router.ts`, `src/types.ts` |
| Listener composition and transport authorization boundary | `src/listener.ts` |
| Unix socket lifecycle and stale-socket handling | `src/transports/unix/`, `test/unix.test.ts`, `test/unix-connection.test.ts` |
| Test host/backend fakes and protocol client | `src/testing/` |
| Protocol and routing conformance | `test/conformance.test.ts`, `test/protocol.test.ts`, `test/server.test.ts` |

## VALIDATION

- Run `bun run test` from this package. The script uses the repository test
  runner with native Bun and per-file isolation.
- Run `bun run typecheck` for the package's test/type declarations and root
  `bun run check` after runtime changes.
- Add focused lifecycle coverage for handshake timeout, disconnect during an
  operation, duplicate close, concurrent session acquisition, and stale-socket
  takeover when those behaviors change.
- Inspect logs and fixtures for secret safety before committing.
