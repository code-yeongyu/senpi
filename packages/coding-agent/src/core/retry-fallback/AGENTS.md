# packages/coding-agent/src/core/retry-fallback

Model fallback chains and hint-aware 429 retry policy for `agent-session.ts`. Pure/injectable modules only — every clock, timer, and registry probe is injected; `core/agent-session.ts` owns the single impure wiring. No local `changes.md`: fork changes track in `src/changes.md` / `core/changes.md`.

## FILES

| File | Role |
|---|---|
| `controller.ts` | `RetryFallbackController`: turn-scoped tried-selector set, `ActiveFallbackState`, `tryFallback` / `maybeRestorePrimary(boundary)` (policy from settings) / `clearForManualModelChange`, content-keyed memo of canonicalized chains |
| `candidates.ts` | `firstUsableCandidate`: the chain scan after the current entry (unknown/self/tried/suppressed/unauthenticated/circuit-open skips; an all-open chain returns its first open entry as the probe) |
| `circuit-probes.ts` | `CircuitProbes`: a session's single probe token (admit / accept / noteFailure / release) and `isHealthExhaustionFailure` (billing + quota exhaustion) |
| `controller-types.ts` | Controller type declarations (`ActiveFallbackState`, deps, reasons) |
| `circuit.ts` | `FallbackCircuitBreaker` shared per resolved agent dir (`fallbackCircuitsFor`): one doubling step per open episode (failures while open take none, senpi#3467), an `exhausted` mark for verdicts other sessions act on, Retry-After bounded by the cooldown ceiling (senpi#2446), single half-open probe lease; `createFallbackCircuitAccess` binds a session's owner id, clock (monotonic by default), and `fallback.*` settings; `admit()` is the only way to route to a half-open entry; admission is per request lane (`turn` / `probe-back:<n>`) and each acquisition gets a fresh generation; `acquireFallbackCircuits` holds a dir's breaker per session |
| `chains.ts` | Selector parse/format, chain-key resolution, `canonicalizeFallbackChains` (bare-selector expansion + registry eligibility) |
| `expansion.ts` | Bare-selector family expansion; `FIRST_PARTY_PROVIDERS` vendor scope; OAuth-first auth tiers; `PROVIDER_PRECEDENCE` tie-break |
| `hint-policy.ts` | Pure 429 hint tiers (`no-hint-fast-fallback` / `tier1-in-turn` / `tier2-fallback-probe-back` / `tier3-fallback-only`) + probe schedule math |
| `probe-scheduler.ts` | ONE armed probe plan per session, max two probes (half-hint, then deadline), injected `setTimeout`/`clearTimeout` |
| `limit-reset.ts` | `limitResetAt`: the wall-clock reset a failed request names (structured diagnostic, usage-limit reset, Retry-After); the session reports the soonest one on `agent_settled.fallbackExhausted` (senpi#3709) |
| `cooldown.ts` | `SelectorCooldowns`: runtime-only selector suppression, injected `now`/`random`, honors `retryAfterMs` |
| `billing.ts` | Billing-class failure detection — under a staying revert policy, billing fallbacks are PINNED (never revert on cooldown expiry) when the billing hit the chain's original model or its account |
| `pin.ts` | `pinAfterSwitch`: pin provenance after one switch (nothing pins under `turn`; otherwise billing pins only when it hit the original or its account) |
| `unusable.ts` | `UnusableEntries`: providers (account limit/billing), gateway upstreams (an account-scoped failure naming a vendor on a multi-vendor provider, senpi#4577) and entries (model-scoped exhaustion) this session saw refuse to serve, on the session cooldowns; a response the provider serves releases the holds it disproves; the chain tries spent providers last and never rests on an unusable fallback |
| `upstream.ts` | `modelUpstream` / `failureUpstream`: the vendor behind a model id and the one vendor a failure names, used to scope a gateway hold to its failing upstream (senpi#4577) |
| `settings.ts` | `RetrySettings` shape (chains, `fallbackRevertPolicy` `turn` \| `cooldown-expiry` \| `never`, provider retry timeouts) resolved via `settings-manager.ts` |
| `validate.ts` | Chain validation with per-selector warnings (unknown models, unsupported thinking levels) |
| `log.ts` | `fallback.log` writer: 5 MiB cap, key allow/blocklists, secret scrubbing |
| `usage-limit.ts` | Whether a usage limit binds one model or the whole account, and its user-facing text |
| `exhaustion.ts` | The rung failures of one fallback walk and their summary |
| `session-reasons.ts`, `transient-network.ts`, `classification-text.ts` | Which failures may switch models, transport-only failures, and the part of a Claude pool refusal that is safe to classify |
| `credential-recovery.ts` | Releases a billing pin and its holds after a sign-in or a stated limit reset |
| `request-shape.ts`, `forced-tool-choice.ts` | Same-model recovery from a rejected request format or a refused forced tool choice |
| `model-config-error.ts`, `profile-override.ts` | Reporter for failures caused by model config; validation of retry override settings |

## WHERE TO LOOK

| Task | File |
|---|---|
| Change when fallback fires or reverts | `controller.ts` |
| Change selector syntax / chain canonicalization | `chains.ts` |
| Change which providers a bare selector expands to | `expansion.ts` |
| Tune 429 wait/probe behavior | `hint-policy.ts`, `probe-scheduler.ts` |
| Add a non-recoverable failure class | `billing.ts` pattern |
| Change resolved settings shape | `settings.ts` + `core/settings-manager.ts` |

## CONVENTIONS

- Everything time- or randomness-dependent is injected (`now`, `random`, `setTimeout`/`clearTimeout`) — tests drive it deterministically with fake timers; never read `Date.now()` directly here.
- Cooldowns and circuits are runtime-only and deliberately never persisted to settings or session files. Cooldowns are per session; circuits are shared by every session in the process on one agent dir (`/new`, `/resume`, `/fork` and in-process subagents included), open only on `transient`/`billing` fall-out, and never make a chain refuse a turn.
- `FallbackReason` is outage-only (`transient` | `hard-error` | `billing`). A provider policy refusal never reaches the controller. Keep `retry.policyRefusalRecovery` off by default on the original whole-turn removal path (senpi#7989).
- With recovery enabled (senpi#10102), derive refusal boundaries from the active path. Remove all inputs after the last accepted step together, including model-visible shell output. Use `isToolStep` for accepted steps including clipped calls. A terminating batch finishes a turn. For old results without outcomes, a subsequent input including a wake or Resume marks the boundary. Preserve tool execution facts across retries, model changes, compaction and reopen. On the first refusal keep preflight failures and interrupted results intact. Strip refused output, details, nested calls and added tool names.
- Use `modelPath` in `policy-refusal-exchange.ts` for requests, compaction and branch summaries. Look past failed attempts. On a second consecutive refusal remove the unfinished turn including delivery references. Keep a single warning across further refusals. Count executed calls before and after the retained cut and list each registered tool once.
- Preview the same removal for summaries after a refusal. Derive file lists and nested calls from that view. Store additional removals and the warning in the accepted checkpoint’s `refusalPlan`. Rebuild checkpoints inside the removed turn from earlier safe text. Preserve unretired child references in tree summaries. An edit to the summarized prefix invalidates a background summary. Use the engine ID forms in `policy-refusal-exchange.ts` or the local entry ID. Name each edited input in the display notice, including inputs folded by Resume, and exclude its raw entry from branch summaries.
- Permit one automatic continuation until an answer. Admit queued human prompts first through a history hold, preserve their origin on edits and let steering join at the next tool boundary. Never restart stopped work or lift a hold on an automatic fallback revert.
- Under the default `fallbackRevertPolicy: "turn"` every fallback ends with its turn: the next turn boundary reverts whatever the cooldown, nothing pins, and the turn-start circuit skip does not move the session (`retry_fallback_applied.scope: "turn"`). The staying policies (`cooldown-expiry` | `never`, `scope: "session"`) keep the older rules: billing-class errors on the chain's original model (or its account) pin the fallback candidate until a sign-in or the stated reset; billing on a fallback target from another account never pins, and a session parked on an unusable fallback returns to the original at the next turn boundary regardless of cooldown or revert policy (senpi#2376); `transient`/`hard-error` fallbacks revert per the policy.
- `canonicalizeFallbackChains` is memoized on chains content — provider-error handling calls it several times per error.
- `fallback.log` scrubs by construction: blocked keys (`headers`, `env`, `authorization`, …), allowlisted data keys only, bearer/api-key text patterns truncated.
- Consumers: `agent-session.ts` (controller wiring), `settings-manager.ts` (resolution), `builtin/model-fallback/` (validate + canonicalize for `/model-fallback`), `builtin/cursor-cli-oauth/index.ts` (the provider's `fallbackEligible` hook), and the RPC, print and interactive modes for failure text.

## ANTI-PATTERNS

- Expanding a bare selector beyond its vendor's `FIRST_PARTY_PROVIDERS` (resellers, gateways, cloud re-hosts, custom providers); only an explicit `provider/...` selector may route there. An unmapped vendor stays on the chain key's own provider.
- Moving a session to another lane of its own vendor through a bare rung (subscription <-> API key, `google` <-> `google-vertex`): a bare rung the session's provider serves stays on that provider, and a same-vendor rung it does not serve adds nothing (senpi#5518). Only another vendor's model named in the chain reaches that vendor's first-party lanes.
- Persisting cooldown or tried-selector state across sessions.
- Two in-flight probes, or arming a second plan without superseding — `probe-scheduler.ts` owns exactly one plan per session.
- Writing raw provider errors/headers to `fallback.log` — always go through `log.ts` scrubbing.
- Treating a billing error as transient — retrying the same account never recovers it.

## NOTES

- Tests: `test/suite/retry-fallback-*.test.ts`.
- `streamRetryTimeoutMs` reconciles to the larger of the cap and 1.1 times `streamStartTimeoutMs` (`core/provider-timeout-retry.ts`), so a granted stream-start budget is never cut short; `0` disables.
