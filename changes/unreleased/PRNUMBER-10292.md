<!-- changes-log: packages/coding-agent/src/core/changes.md -->
## 2027-01-02 - Keep a Stop's notices for the next message after release mode (senpi#10292)

### What changed

- `packages/coding-agent/src/core/engine-turn-input.ts`: `EngineTurnInput.begin()` looks for kept notices when no hold is left and delivers them with the next input, deferring consumption to settlement, while a session with neither a hold nor notices is unchanged.
- `packages/coding-agent/src/core/agent-session.ts`: `_captureReleaseExtras()` also captures the abort generation when kept notices wait without a hold, so a Stop during the delivering turn keeps them for the next release.

### Why

- `resume_session` with `mode: "release"` releases the Stop hold but leaves the kept notices. `begin()` returned at the missing hold before it looked for them, so the next message never carried them.

### Why an extension could not handle it

- The held-notice ledger and the delivery of its wakes belong to the session core.

### Expected merge conflict zones

- LOW: `packages/coding-agent/src/core/engine-turn-input.ts` in `begin()`, and `packages/coding-agent/src/core/agent-session.ts` in `_captureReleaseExtras()`.

<!-- changes-log: packages/coding-agent/CHANGELOG.md -->
### Fixed
- After `resume_session` with `mode: "release"`, the notices kept during a Stop ride the next message, and a Stop during that turn keeps them for the next release ([#10292](https://github.com/code-yeongyu/senpi/issues/10292))
