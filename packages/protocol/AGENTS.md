# packages/protocol

`@earendil-works/pi-protocol` owns message envelopes and framed CBOR, not sockets or service semantics. Export through `src/index.ts`. The [client](../client/AGENTS.md) and server own transport and handshake ordering: the client sends `hello` with `PROTOCOL_VERSION` first.

## Validation

- Add fields and derived types in `src/protocol.ts`. Keep TypeBox envelopes strict (`additionalProperties: false`). `call`, `result` and `update` are opaque to TypeBox; [Chord](../chord/AGENTS.md) interprets service payloads.
- In `src/codec.ts`, `parseClientMessage` and `parseServerMessage` require both TypeBox `Check` and Chord's `isJsonValue` on the entire message. Omit absent optional fields: explicit `undefined` and nonfinite numbers fail the JSON check. Validate before encoding and after CBOR decoding. Cover both directions in `test/protocol.test.ts`.

## Framing

- `src/framing.ts`: prefix one CBOR payload with its byte length as a big-endian unsigned 32-bit integer. Exercise split and coalesced frames in `test/framing.test.ts`.
- Call `end()` to detect truncation. Replace a failed `ClientMessageDecoder` or `ServerMessageDecoder`; it cannot resume after malformed input.
- The codec uses `maxFrameLength` (default 16 MiB) for the CBOR byte limit. `src/cbor/options.ts` defaults to 1,000,000 entries per container and depth 64 (configurable up to 512). Test limits in `test/cbor/cbor.test.ts`.

## Verification

On a fresh checkout run `bun run build:offline` at the repository root first. In this package run `bun run build` and `bun run test` (Bun-hosted Vitest, already in run mode). For schema or codec changes, also run the client and server suites and root `bun run check`.
