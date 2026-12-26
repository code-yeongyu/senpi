# packages/chord

`@earendil-works/chord` composes applications from facets and services. Keep it independent of Pi: `test/boundary.test.ts` rejects Pi package dependencies and relative imports outside `src/`. The [protocol](../protocol/AGENTS.md) owns message framing; the [client](../client/AGENTS.md) owns connections.

## Composition and services

- `src/index.ts` exports the public API. Start in `src/api.ts` for `defineFacet`, `defineService` and `createFacetHost`. The host delegates activation, reload and disposal to `FacetKernel` in `src/facets/host.ts`.
- `combineFacetLoaders` loads in order. If a loader fails, start disposal of previously loaded groups in reverse order and collect cleanup failures alongside the load error. It lives in `src/api.ts` and disposes through `src/facets/loader.ts`. See `test/facet-loader.test.ts`.
- Trace remote bindings through `src/services/consumer.ts` and endpoints through `src/services/provider.ts`. Change service payload parsers in `src/services/wire.ts` with `test/service-wire.test.ts`. `src/json.ts` owns `isJsonValue` and `copyJson`.
- For replicated state, pair `src/services/state.ts` with the snapshot and update codecs in `src/services/state-codec.ts`. Check delivery in `test/state-delivery.test.ts`. The `./context` and `./delta` entry points are `src/context/index.ts` and `src/delta/index.ts`.

## Node entry points

- Load bundles through `./node` (`src/node.ts`): `src/node/bundle-loader.ts` reads artifacts and manifests.
- Build bundles through `./bundler` (`src/bundler.ts`): `bundleFacets` lives in `src/node/bundle.ts` and `bundleFacetPackage` in `src/node/package.ts`. Keep these separate from the root export. See `test/bundle.test.ts`.

## Verification

From this package run `bun run build` and `bun run test`. The test script runs Vitest under **Node**, unlike the client and protocol scripts. For cross-package changes run root `bun run build:offline` before testing consumers.
