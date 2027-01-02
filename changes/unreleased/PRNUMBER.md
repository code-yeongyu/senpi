<!-- changes-log: packages/coding-agent/src/modes/rpc/changes.md -->
## 2027-01-02 - Keep a host that answers the compatibility check late under policy fallback (senpi#10290)

### What changed

- `packages/coding-agent/src/modes/rpc/host-ensure-outcome.ts` keeps a host that accepts the compatibility probe but does not answer within `HOST_PROBE_TIMEOUT_MS` under policy `fallback`, logs the timeout with its limit, asks once more in the same run and judges that answer before any reuse; the probe limit and `ensureHost` launch seams are injectable through `_test`.
- `packages/coding-agent/src/modes/rpc/host-probe.ts`, `host-socket-request.ts` and `rpc-auth-client.ts` report whether the probe connected and ran out of time.
- `packages/coding-agent/src/modes/rpc/host-runner.ts` forwards an ensure request's `_test` seams to `ensureOutcome`.
- `packages/coding-agent/docs/rpc.md` describes the timeout fallback and the late-answer judgement.

### Why

- A loaded host that misses the probe limit is alive and may run another engine build. Answering `reuse` made the caller hand the host over and reload every session; any later answer in the same run must still be judged.

### Why an extension could not handle it

- The host compatibility probe and the fallback decision live in the RPC host ensure path.

### Expected merge conflict zones

- `packages/coding-agent/src/modes/rpc/host-ensure-outcome.ts` at `ensureOutcome` and its `probe_before` step.
- `packages/coding-agent/src/modes/rpc/host-runner.ts` at the `ensure` request variant and its `ensureOutcome` call.

<!-- changes-log: packages/coding-agent/CHANGELOG.md -->
### Fixed

- Under `--policy fallback`, `senpi host ensure` now keeps a live host that does not answer its compatibility probe within the limit, reports `fallback` with reason `probe_timeout` (or the judged mismatch), and logs that the probe timed out with the limit in ms; an answer that arrives later in the same run is judged first, so a same-version host still reuses. ([#10290](https://github.com/code-yeongyu/senpi/issues/10290))
