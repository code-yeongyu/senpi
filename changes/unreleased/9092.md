<!-- changes-log: packages/coding-agent/src/core/changes.md -->
## 2026-12-20 - Share the lazy installation callback (senpi#9090)

### What changed

- `packages/coding-agent/src/core/settings-manager.ts`: exposes one readonly lazy installation-device callback.
- `packages/coding-agent/src/core/model-runtime.ts`: references that callback property for the default login option without adding constructor-time reads.
- `packages/coding-agent/src/modes/rpc/connection-handler.ts`: uses the same session callback for fresh `AuthStorage.login`; reauthorization relies on the attached runtime.

### Why

- The previous fix-forward added a frozen-ledger exception for duplicated synchronous edges. This moves the callback to one shared property and removes the extra runtime field and duplicate caller path.

### Why an extension could not handle it

- Runtime and RPC login option construction are core-owned authentication boundaries.

### Expected merge conflict zones

- LOW: `SettingsManager.getInstallationDeviceId`, `ModelRuntime.login`, and `startLogin` option forwarding.
