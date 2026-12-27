# senpi append-only structured compaction: design and formal spec

Dated 2026-12-21. Base: `code-yeongyu/senpi` `main` at `4164ab2d32`. Idea credit: GitHub user @DevNewbie1826.

| File | What it is |
|---|---|
| `DESIGN.md` | The design, the tla-ts properties and results, the test and benchmark spec, and the PR plan. The tracking issue body is this file. |
| `models/chunk-core.ts` | Reference implementation of merge, reconciliation and cap enforcement. Pure, no dependencies. |
| `models/chunk-log.tla.ts` | Data-plane model (three profiles). |
| `models/compaction-lifecycle.tla.ts` | Control-plane model: triggers, validation retry, commit, crash. |
| `models/mutants.json` | Baselines, reachability witnesses and seeded bugs with the property each must break. |
| `models/run-models.ts` | Runs every case and writes `evidence/`. |
| `evidence/RESULTS.md` | Result table of the last run. One `.txt` log per case next to it, and `SHA256SUMS`. |
| `evidence/finding-F1-idle-starves-ceiling.txt` | Checker output for the starvation bug in the first draft of the trigger policy. |

Delivered on 2026-12-21:

- Tracking issue: https://github.com/code-yeongyu/senpi/issues/9268 (body is `DESIGN.md` without its title; three comments carry the model sources and the run evidence).
- Slack thread in #product-omo-core: https://sisyphus-labs.slack.com/archives/C0C50M2NFU5/p1797812123446449
- Handoff sent to the lead-tokyo thread and the personal seat. This lane changed no product code and opened no PR; P0 to P8 in `DESIGN.md` section 8 belong to the implementation lanes.

Rerun everything (about seven minutes, needs bun and network access for `bunx tla@0.0.24`):

```sh
cd models && bun run-models.ts ../evidence
```

One model on its own:

```sh
cd models && bunx tla@0.0.24 chunk-log.tla.ts -noTE -workers 1
```

`chunk-log.tla.ts` checks the `scaled` profile as written; `run-models.ts` switches profiles by rewriting the `PROFILES.scaled` line in a temporary copy.
