# Performance Audit Baseline (2026-12-20)

## Scope
This baseline covers the RPC session-open path, repository-wide static checks, and the existing TLA-ts safety models. Measurements were captured from a clean worktree with synthetic/mock providers and no credentials.

## Measurements

| Workload | Result |
| --- | --- |
| `bun scripts/bench-open-session.ts 100` | p50 round trip **30.33 ms**; wall **8.13 s**; peak RSS **503,300 KB** |
| `bun run check` | wall **26.56 s**; peak RSS **1,849,332 KB**; pass |
| TLA-ts all models | **8/8 pass**, drift **0** |

## Observed hot path
The existing `open_session` timing and prior profile evidence point to the RPC host/session setup path as the first optimization surface. Candidate costs include candidate enumeration, process spawning, serialization, segment search, and session loading. This is tracked by the existing senpi issue #3566; this document does not create a duplicate issue.

## Ideal state
- Heavy per-session tool work is isolated from the shared host loop.
- Session open remains crash-isolated and bounded under concurrency.
- p50 and p95 session-open latency do not regress, and peak RSS is measured in CI.
- TLA-ts lifecycle models remain passing with zero drift.

## Next proof step
Add a focused regression benchmark/guard for the host-loop path before changing implementation. Any optimization must preserve the existing RPC, lifecycle, and TLA-ts checks.
