# Append-only structured compaction for senpi

Design and formal specification, 2026-12-21. Base: `code-yeongyu/senpi` `main` at `4164ab2d32`.

**Compaction should append one validated six-slot chunk per cycle and never rewrite an earlier one; merging and the size cap run in code, and a compaction starts only at the pre-overflow ceiling or once the prompt cache is already cold.** The data plane and the control plane are modelled in `tla-ts`; 4 baseline runs pass, and 18 seeded bugs and 5 reachability witnesses each fail on the property that should catch them. The first draft of the trigger policy had a starvation bug that the checker found; the fix is part of this design.

## Credit

The idea comes from community contributor **@DevNewbie1826**: keep earlier summary chunks byte-immutable, summarize only the new range, give every chunk six strict slots, and merge old chunks in code. The opening-request anchor in section 4.6 is their follow-up suggestion. Every PR in the plan below carries the same credit.

## 1. What happens today

Every compaction after the first feeds the previous summary back to the model and asks for a full rewrite. The loop exists in the core mechanics, in the builtin policy extension and in the agent harness:

- Core mechanics: `UPDATE_SUMMARIZATION_PROMPT` (`packages/coding-agent/src/core/compaction/compaction.ts:839`) with the summary inlined in `<previous-summary>` (`:1156`). `prepareCompaction` reads it from the newest compaction entry (`:1383`).
- Builtin policy extension, the default route: its `session_before_compact` handler (`packages/coding-agent/src/core/extensions/builtin/compaction/index.ts:809`) builds the `update` prompt whenever a previous summary exists (`speculative.ts:222`, `:311`), which is `MERGED_COMPACTION_PROMPT_UPDATE` (`prompts.ts:89`). Rule R3 (`prompts.ts:31`) asks the model to keep three sections immutable. That is an instruction to a model, and no code checks it.
- Agent harness: the same prompt and tag (`packages/agent/src/harness/compaction/compaction.ts:480`, `:597`).

That one mechanism causes the defects below.

1. Facts decay. Each cycle re-encodes every earlier fact through a model. Nothing in code checks that a path, a line number or a constraint survived.
2. The prompt cache breaks at the summary. The compaction entry renders as one text block (`messages.ts:251`), and the rewritten text differs from its first byte, so nothing after the pinned brief can be read from cache on the next request.
3. The rewrite must fit the output cap. The answer is limited to `min(floor(0.8 * reserveTokens), model.maxTokens)` (`compaction.ts:1101`) and a `length` stop is a hard failure (`compaction.ts:765`). A rewrite grows with the session, and a `length` stop already fails compactions in the field (#8585).

The trigger adds a fourth. Compaction starts at a ratio of the window, 0.8 for windows above 512k (`policy.ts:61-80`), so a 1M-window session compacts near 800k tokens in the middle of active work with a warm cache. The idle path (`idle.ts:33`) uses the same ratio and knows nothing about cache lifetime.

Reproduction, from the code path:

1. Run one session through two compactions (`/compact`, a few more turns, `/compact` again).
2. The second summarization request carries the whole first summary inside `<previous-summary>` and asks the model to emit every section again.
3. In the session file, the second compaction entry's `summary` is new model output. It shares no guaranteed prefix with the first.

The size of the decay and the cache cost are not measured yet. Section 7 defines the benchmark that measures both against the design below.

## 2. Goals

- An earlier chunk is never sent back through a model and never changes, except by the code-only merge in section 4.4.
- A recorded Fact or Forbidden entry is either readable in the summary or listed in an eviction ledger with a visible count. It is never dropped silently.
- The whole summary stays at or below 60% of the context window, enforced in code.
- One compaction costs one model answer that covers only the new range, so its size does not grow with session age.
- Malformed output never stalls a session.
- Existing session files, settings, warm anchors, estimate cache keys and branch summaries keep working.

Out of scope: OpenAI remote compaction lanes, branch summaries (single-shot, no rewrite loop), and a retrieval tool for evicted items.

## 3. Shape of the change

A compaction entry keeps its current shape. Its `summary` string becomes the concatenation of chunk texts, and `details.chunkLog` holds the structured form of the same chunks.

```
entry k     summary = chunk1 + chunk2 + chunk3
entry k+1   summary = chunk1 + chunk2 + chunk3 + chunk4          (pure append)
entry k+6   summary = rollup(1..5) + chunk6 + chunk7 + chunk8 + chunk9   (ninth chunk: count bound reached)
```

The range each compaction summarizes does not change: it is today's `messagesToSummarize`, the entries after the previous compaction's kept window and before the newest `keepRecentTokens` (20,000 by default, `compaction-settings.ts:23`; the existing policy scales it to 50,000 on a 1M window, `policy.ts:124`). Cut-point selection, the pinned brief and split-turn detection are untouched.

## 4. Design

### 4.1 Chunk log and persistence

`CompactionEntry` (`session-manager.ts:364`) gains no field. `details` gains one optional key next to the ones that exist today (`readFiles`, `modifiedFiles`, `schema`, `taskIntent`):

```jsonc
"chunkLog": {
  "schema": "senpi.compaction.chunk-log.v1",
  "nextSeq": 10,
  "chunks": [
    { "seq": 5, "lo": 1, "kind": "rollup", "offset": 0, "length": 1830, "sha256": "...",
      "slots": { "goal": [], "decisions": [], "facts": [], "done": [], "todo": [], "forbidden": [], "opaque": [] },
      "anchor": { "entryId": "...", "bytes": 912, "sha256": "..." }, "evicted": 0 },
    { "seq": 6, "lo": 6, "kind": "model", "offset": 1832, "length": 640, "sha256": "...", "slots": { } }
  ],
  "evicted": [ { "slot": "facts", "seq": 2, "text": "..." } ]
}
```

- `summary` is the source of truth for what the model sees. Each chunk text is frozen when it is created and addressed by `offset`, `length` and `sha256`, so a later renderer change never alters an old chunk.
- `slots` is the source of truth for merging. Every item carries the sequence number it was recorded under.
- `evicted` lists the items the cap removed in this compaction, in full. Older entries keep their own lists, and the session file is append-only, so the ledger is the union along the branch path.
- Reading: the log is used only if the schema is known, the chunks tile `summary` exactly and every hash matches. Otherwise the entry is a legacy summary (section 4.9).
- The newest compaction entry on a branch path is the single source of truth. Sibling branches each derive their own `nextSeq`.

### 4.2 Six slots

The model answers with one JSON object:

```json
{
  "goal": ["string"],
  "decisions": [{ "key": "auth-store", "decision": "string", "why": "string" }],
  "facts": ["`packages/x/src/y.ts:120` throws `ERR_X (0x5E3A)`"],
  "done": [{ "id": "t5.1" }, { "text": "string" }],
  "todo": ["string"],
  "forbidden": ["verbatim user constraint"]
}
```

| Slot | Holds | Rule enforced in code |
|---|---|---|
| Goal | What the user wants, in their words where possible | Exact-text union on merge |
| Decisions | One decision per topic key | Same key in a newer chunk supersedes the older one; the renderer marks it `(supersedes seq N)` |
| Facts | Paths, line numbers, error strings, ids, hashes | Literals go in backticks; every backticked literal must occur byte-for-byte in the summarized messages |
| Done | Finished work, by todo id when one exists | Removes the Todo with that id; Done wins a tie inside one chunk |
| Todo | Open work | Ids are assigned by code as `t<seq>.<n>`, never by the model |
| Forbidden | User constraints | Each entry must be a verbatim quote of a user message in the range; evicted last |

The prompt carries a short index of open todo ids and active decision keys, so the model can close a todo or supersede a decision by reference. It never carries earlier chunks for rewriting.

Validation has two layers and one shared retry:

- Shape. After trimming and removing at most one code fence, the whole answer must parse as one object with exactly these six keys, the right types, non-empty strings, at most 64 items per slot and 2,000 characters per item. Unknown keys and unknown `done` ids are errors.
- Provenance. The backtick rule for Facts and the quote rule for Forbidden, checked against the full messages, not the truncated serialization (`utils.ts:107`).

### 4.3 Generating a chunk

1. Build the request for the new range only. Each route keeps its transport: the builtin extension sends the range as native messages with the instruction as a trailing user message (`speculative-summary.ts:236`), and the core route keeps its cache-friendly and standalone forms. What changes is the instruction, and that no earlier summary is attached for rewriting.
2. Validate. On any error, ask once more with the error list attached.
3. If the second answer still fails the shape check, commit it as a plain chunk: the answer text is kept verbatim in an `opaque` slot. If only provenance fails, the unverifiable items move to `opaque` with their slot label and the rest stays structured.
4. A provider error, a timeout, an empty answer or a `length` stop takes the existing path (summarization retry, circuit breaker, deterministic fallback). In append-only mode the fallback text is appended as a plain chunk, and earlier chunks are untouched.

A split turn produces two chunks, one for the history range and one for the turn prefix, instead of today's merged text (`compaction-execution.ts:159`). File lists are computed from tool calls as today and recorded per chunk; `details.readFiles` and `details.modifiedFiles` stay cumulative.

### 4.4 Rollup without a model

When a ninth live chunk arrives, the oldest five are merged in code into one `rollup` chunk whose `seq` is the newest sequence number it covers. Sequence numbers are never reused, so "newer" always means "higher seq".

- Goal, Facts, Forbidden: union by exact text. A repeated string keeps its newest occurrence. Strings that differ by one byte stay separate.
- Decisions: one per key, the highest seq.
- Done and Todo: each id ends in the state of its newest mention.
- Opaque text and the anchor: carried verbatim.

A rollup loses nothing from Goal, Facts, Forbidden or opaque text. It rewrites the head of the summary, so it happens at most once per four compactions.

### 4.5 The 60% cap

`cap = floor(0.60 * contextWindow)`; `lowWater = floor(0.75 * cap)`. For a 1M window that is 600,000 and 450,000 tokens. After every append, in code:

1. If the summary is over the cap, merge all chunks into one. This is still lossless.
2. If it is still over, evict items oldest-first in this order: Done, opaque, Facts, Decisions, Goal, Todo. Forbidden goes only when nothing else is left anywhere, and only as far as the cap requires. The anchor never goes.
3. Once eviction was needed, continue down to `lowWater` so the next append does not evict again. This step never takes Forbidden.

Every evicted item is written to the ledger, and the head chunk shows a count (`Evicted by the size cap: 12 items, kept in the session file`). Because the cap is enforced after the model call and in code, output limits cannot make it fail. A model switch to a smaller window re-runs the same function with the new cap instead of regenerating the summary (`allowSummaryOnly`, `compaction.ts:1365`).

### 4.6 Opening-request anchor

@DevNewbie1826's follow-up: keep a small verbatim slice of the user's opening request in chunk 1 and protect it across rollups.

senpi already keeps the opening request in related ways. `firstUserMessage` pins the whole first user message on the compaction entry (`session-manager.ts:382`; #8307 extended it to the remote route and the harness), and the builtin extension stores a model-extracted `<task-intent>` block capped at 4,096 bytes (`task-intent.ts:5`). The first is unbounded in size and sits outside the summary; the second is paraphrased by a model.

Decision: adopt the anchor, built in code.

- Source: the session brief located by `findSessionBrief` (`session-brief.ts:27`), so a message the projection excludes is never pinned back.
- Content: the leading slice of its text, cut at a character boundary at 4,096 UTF-8 bytes, with an explicit omission marker when cut. No model touches it.
- Placement: the first field of the head chunk, rendered as `<original-request>`. Rollups carry it byte-identically and the cap never evicts it. It counts toward the cap, so the budget math stays honest.
- Authority: it is provenance. A newer Goal or Forbidden entry still overrides it, as the existing task-intent anchor already states.

It does not replace `firstUserMessage`. It makes the opening request part of the checked log, and it gives `details.taskIntent` a code-built value for older readers.

### 4.7 Cache-aligned dual trigger

| Trigger | Condition | On summarizer failure |
|---|---|---|
| (a) Ceiling | `tokens + pendingInput + effectiveReserve >= contextWindow`, the existing hard-limit valve (`policy.ts:161`) | Required: deterministic fallback commits a chunk |
| (b) Idle | No turn running; time since the last cache touch at least `max(5 min, model prompt-cache TTL)`; `tokens >= min(200,000, 50% of the window)`; below the ceiling | Best effort: abandoned, with the bounded retries idle work has today (`idle-retry.ts:12`) |
| Manual | `/compact` between turns | Required |

- The ceiling is the largest context for which the next request still fits its reserved output. With the current reserve scaling that is 960,000 tokens on a 1M window and 183,616 on a 200k window. A literal 99.9% would leave about 1,000 tokens, less than one answer.
- A cache touch is a provider request or a keepalive ping (`cache-keepalive`), and the TTL comes from `resolvePromptCacheTtlSeconds` (`packages/ai/src/utils/prompt-cache-ttl.ts:553`), so the idle trigger never fires while the cache is still warm.
- During an active turn below the ceiling nothing compacts. Raw context and the warm cache stay intact.
- Priority, from model finding F1 (section 5.3): at the ceiling only the required path runs. A new prompt waits for it, and the idle trigger is disabled there.
- Background (speculative) generation stays. It prepares a chunk without changing context, and the result is applied only when (a) or (b) fires.
- Rollout: the trigger change applies first to windows above 512k, where today's ratio is 0.8. Smaller windows keep the ratio trigger until the benchmark has run on them. The append-only log applies to every window.

### 4.8 Rendering and the cache prefix

With a chunk log, the compaction summary message renders as several text blocks: the fixed preamble with chunk 1, one block per later chunk, and a final block with the closing tag and the reply-language note. The concatenation is byte-identical to a single block, so token estimates do not change.

After an append, the request bytes through the last earlier chunk equal the previous request's bytes. Providers with automatic prefix caching can reuse them as they are. For providers with explicit breakpoints, the last sealed chunk block takes one breakpoint when one is free; Anthropic allows four (`anthropic-cache-breakpoints.ts:2`).

The preamble for chunked summaries adds the reading rules: chunks are chronological, a later chunk wins, a Done id closes a Todo, Forbidden entries accumulate. Each new chunk ends with a code-generated line listing the todo ids still open.

### 4.9 Compatibility

| Surface | Effect |
|---|---|
| Session JSONL | No new entry type and no new entry field. `details.chunkLog` is optional. |
| Old session, new binary | The legacy summary becomes chunk 1 as opaque text. It is never sent to a model again; the next compaction appends chunk 2. |
| New session, old binary | `summary` is ordinary text, so the old binary works and rewrites it. A later upgrade finds no valid log and adopts the text as legacy. |
| `warm-anchor.ts` | Unchanged. A background chunk also records the seq it was prepared against, and the commit is a compare-and-append. |
| `estimate-cache-key.ts` | Unchanged. The key is still built from `{ role, summary }` (`:28`). |
| Branch summarization | Unchanged. It reads a compaction entry as summary text (`branch-summarization.ts:188`). |
| `firstUserMessage`, `systemMessage`, reply-language fields | Unchanged. |
| Deterministic fallback, hook-provided and remote compactions | Entries without a chunk log are adopted as legacy text by the next local compaction. |
| Settings | Every existing key keeps its meaning. |

### 4.10 Settings

| Key under `compaction` | Default | Meaning |
|---|---|---|
| `strategy` | `"rewrite"`, then `"append-only"` after the benchmark gate | Which summary path runs |
| `summaryCapRatio` | `0.6` | Hard cap as a fraction of the window |
| `idleCompactionAfterMs` | `300000` | Idle time before trigger (b); never less than the model's prompt-cache TTL |
| `idleCompactionMinTokens` | `200000` | Floor for trigger (b); never more than half the window |

Constants, not settings: batch of 5, 8 live chunks, low-water at 75% of the cap, 4,096-byte anchor, one validation retry.

## 5. Formal model (tla-ts)

Checker: `tla` 0.0.24 (`bunx tla@0.0.24 <file> -noTE -workers 1`). Sources are in `models/`; `bun models/run-models.ts` reruns everything and writes `evidence/`.

### 5.1 Models

- `chunk-core.ts` is the reference implementation of merge, reconciliation and cap enforcement: pure, no dependencies. The models import it, and the implementation PR is expected to ship it so the models keep checking the code that runs.
- `chunk-log.tla.ts` is the data plane. One action appends a chunk built from any model answer in the profile and enforces the bounds as one atomic commit. Profiles: `scaled` (every slot kind, small bounds), `production` (8 live chunks, oldest 5 merged, 13 compactions) and `pressure` (a cap so tight that only Forbidden is left to evict).
- `compaction-lifecycle.tla.ts` is the control plane: turns, idle ticks, keepalive pings, the three triggers, background generation, a summarizer that may answer `valid`, `malformed` or `failed`, commit, and crash at any point.

### 5.2 Properties

| Requirement | Property | Model |
|---|---|---|
| Prefix immutability | `prefixImmutable`: a compaction inside the bounds is a pure append; one that enforces a bound may rewrite only a head rollup, and the chunks after it are byte-identical | chunk-log |
| | `committedPrefixIsImmutable`: committed chunks never change, across crashes too | lifecycle |
| Zero silent loss | `noSilentLoss`: every Fact, Forbidden and opaque body ever recorded is live or in the ledger | chunk-log |
| | `tombstoneMatchesLedger`, `ledgerIsAppendOnly`, `forbiddenEvictedLast` | chunk-log |
| Cap of 60% | `budgetCap`, `liveChunksBounded` | chunk-log |
| Monotonic seq | `seqMonotonic` (both models), `itemsStayInsideTheirChunk` | both |
| Newer decision wins | `decisionNewestWins` | chunk-log |
| Done removes Todo | `doneRemovesTodo` | chunk-log |
| Anchor protected | `anchorPreserved` | chunk-log |
| Idle-trigger cache safety | `triggerIsCacheSafe`, `activeTurnKeepsRawContext`, `ceilingNeverExceeded` | lifecycle |
| Malformed-JSON liveness | `isCompacting` leads to `isSettled`; `isAtCeiling` leads to `isBelowCeiling`; `atMostTwoAnswers`; `plainOnlyAfterRetry` | lifecycle |
| Crash and replay | `replayIdempotent`: enforcing a committed log changes nothing | chunk-log |
| | `rawDropsOnlyOnCommit`: raw context is dropped only by a committed chunk | lifecycle |

### 5.3 Results

Run of 2026-12-21 on Linux x64, `tla` 0.0.24: 27 cases, 27 agree with their expectation.

Baselines, each a complete search with no violation:

| Model and profile | Result | Distinct states | Search depth | Time |
|---|---|---|---|---|
| `chunk-log.scaled` | pass, exit 0 | 18,281 | 6 | 132s |
| `chunk-log.production` | pass, exit 0 | 16,383 | 14 | 124s |
| `chunk-log.pressure` | pass, exit 0 | 4,693 | 6 | 34s |
| `compaction-lifecycle` | pass, exit 0 | 57,312 | 47 | 52s |

Reachability witnesses. Each adds a property that must fail, which shows the path it names is reachable inside the bounds:

| Id | Claim | Outcome |
|---|---|---|
| W1 | The scaled profile reaches cap evictions, so the loss and ledger properties are exercised. | `witnessNoEviction` fails as required |
| W2 | The pressure profile reaches the state where only Forbidden is left to evict. | `witnessForbiddenNeverEvicted` fails as required |
| W3 | The production profile rolls a rollup into a second rollup (oldest 5 of 9, twice). | `witnessNoSecondRollup` fails as required |
| W4 | The lifecycle model commits a plain-text fallback chunk after two malformed answers. | `witnessNoPlainCommit` fails as required |
| W5 | The lifecycle model commits a chunk through the idle trigger. | `witnessNoIdleCommit` fails as required |

Seeded bugs. Each is one bug seeded into a copy of the models, and it must break the named property:

| Id | Seeded bug | Property that failed |
|---|---|---|
| A1 | Every compaction re-merges all earlier chunks, as the previous-summary rewrite loop does today. | `prefixImmutable` (exit 13) |
| A2 | A rollup keeps the newest chunk's Facts and drops older ones. | `noSilentLoss` (exit 12) |
| A3 | The cap evicts an item without writing its ledger line. | `noSilentLoss` (exit 12) |
| A4 | The hard cap is never enforced. | `budgetCap` (exit 12) |
| A5 | A rollup keeps the oldest decision per key instead of the newest. | `decisionNewestWins` (exit 12) |
| A6 | A rollup does not carry the opening-request anchor. | `anchorPreserved` (exit 12) |
| A7 | A Todo stays open after a newer Done names it. | `doneRemovesTodo` (exit 12) |
| A8 | The cap evicts Forbidden entries before lower-value slots. | `forbiddenEvictedLast` (exit 13) |
| A9 | A rollup takes the oldest merged sequence number instead of the newest. | `seqMonotonic` (exit 12) |
| A10 | Eviction down to the low-water mark is allowed to take Forbidden entries. | `forbiddenEvictedLast` (exit 13) |
| B1 | The idle trigger fires while the prompt cache is still warm. | `triggerIsCacheSafe` (exit 13) |
| B2 | The idle trigger fires below the 200k floor. | `triggerIsCacheSafe` (exit 13) |
| B3 | Malformed output is retried without a bound. | `atMostTwoAnswers` (exit 12) |
| B4 | After the retry also fails validation the compaction gives up instead of committing plain text. | `isAtCeiling` (exit 13) |
| B5 | Neither the warm-anchor check nor the compare-and-append at commit rejects a chunk prepared before another compaction. | `seqMonotonic` (exit 12) |
| B6 | First draft of the trigger policy: at the ceiling a prompt may start and the best-effort idle trigger may run before the required ceiling compaction. | `isAtCeiling` (exit 13) |
| B7 | After two malformed answers the raw context is dropped without a committed chunk. | `rawDropsOnlyOnCommit` (exit 13) |
| B8 | A manual compaction may start and commit in the middle of an active turn below the ceiling. | `triggerIsCacheSafe` (exit 13) |

A1 is the current behaviour: re-merging every earlier chunk on each compaction is what the `<previous-summary>` loop does, and `prefixImmutable` rejects it after two compactions.

Finding F1. The first draft let a prompt start at the ceiling and let the idle trigger run there. The checker returned this loop for `isAtCeiling` leads to `isBelowCeiling`:

```
prefix: beginTurn, turnStep x3 (context now at the ceiling), startWarm
loop:   endTurn, beginTurn, endTurn, tick, tick, triggerIdle, modelReply("failed"), beginTurn
```

The best-effort idle compaction keeps failing and keeps the required ceiling compaction from running, while each new prompt resets the idle retry count. The priority rule in section 4.7 removes the loop, and the draft is kept as mutant B6.

### 5.4 Bounds and assumptions

- Costs are abstract units, not tokens, and chunk text is a short id. The product must test the same properties over real text (section 6).
- Fairness is assumed for the ceiling check, the summarizer's answer, commit and acknowledge. The ceiling check runs before every request and the stream watchdogs bound a summarizer call. No fairness is assumed for the user or for the idle trigger.
- A retry property over a flag cannot see an unbounded retry: a malformed answer repeated forever leaves a flag-only state unchanged. The model therefore counts summarizer answers (`atMostTwoAnswers`), and mutant B3 fails on it.
- Crashes are finite (two per run). An endless crash loop is outside the model.
- One branch path, one session process. Provider cache behaviour is a two-state abstraction.
- For step properties the checker prints a note about narrowed parameter bounds (`arrays up to length 3`). A control run showed that the note does not filter real states: a seeded rewrite of chunk 5 in a six-chunk log was still reported.
- A pass holds inside these bounds only.

## 6. Verification plan

Unit tests (Vitest, faux provider, no prose pinned):

- Shape validation as a table: valid, missing slot, extra key, wrong type, empty string, over-length item, fenced JSON, JSON wrapped in prose, unknown `done` id.
- Provenance: a backticked literal absent from the range is rejected; one that sits past the 2,000-character serialization cut is accepted.
- Rollup: exact-text union keeps near-duplicates apart, newest decision wins, Done wins a tie, anchor and opaque text carried.
- Cap: count rollup, full merge, eviction order, ledger lines, tombstone count, low-water stop, no Forbidden eviction for low-water.
- Log reading: valid log, hash mismatch, legacy entry, fallback and remote entries.
- Anchor: byte cap on a multi-byte boundary, excluded brief gives no anchor, hash stable across rollups.
- Trigger: a decision table over context size, idle time, cache TTL, keepalive and the ceiling priority rule.

Property tests (seeded generator in the repo, no new dependency): 10,000 random append sequences over real chunk text and the real token estimator, asserting the properties of section 5.2 that the model checks over abstract costs.

Integration tests (`test/suite/`, faux provider):

- Six consecutive compactions: each entry's `summary` starts with the previous one, each compaction makes one model call (two on a split turn), and no request contains `<previous-summary>`.
- One malformed answer then a valid one gives a model chunk after one retry; two malformed answers give a plain chunk and the session continues; a provider error takes the existing fallback and leaves earlier chunks untouched.
- Reloading the session file after each compaction yields the same log; a truncated last line leaves the previous log intact; a background chunk prepared against an older seq is rejected.
- A legacy compacted session is adopted without a model call, and a new entry parses under the current `CompactionEntry` reader.
- With fake timers: idle five minutes with a cold cache above the floor compacts; a keepalive ping prevents it; an active turn below the ceiling never compacts; at the ceiling the compaction runs before the request.
- Branch summarization over a chunked entry; harness parity in `packages/agent`.

The tla-ts suite runs as a script test on `main`.

## 7. Benchmark: 1M window, rewrite against append-only

Location: `packages/evals`, opt-in like every eval there, declared with `evalHarnessTable(...)` so the existing reporter produces the baseline-versus-candidate table. The baseline arm runs `strategy: "rewrite"` with the current prompts and the candidate arm runs `strategy: "append-only"`, both on the same inputs.

Fixture. A deterministic transcript generated from a fixed seed over a pinned commit of this repository as the file corpus: six segments of real-shaped tool traffic (reads, edits, shell output) of about 250,000 tokens each. The fixture's SHA-256 is recorded in the report.

Model calls. Segments are appended to the session as recorded entries, without a model call. The model is called for each compaction, for the probe questions, and in Part B for one fixed request before and after each compaction, which writes and then reads the cache.

Planted items, each a literal that cannot be guessed:

- 12 facts, four in segment 1 (front), four in segments 3 and 4 (mid), four in segment 6 (tail): six Facts (path with line, error string with code, hash, config value), two Decisions, two work items, two Forbidden constraints.
- 4 traps: a near-miss literal in tool output (same path, different line); a decision made in segment 1 and reversed in segment 3; a question about something never stated; a todo planted in segment 1 and completed in segment 4.

Part A, fidelity over six cycles. Compaction is forced after each segment. After every cycle the same 16 questions are asked on a fork of the session, so a probe never enters the context of a later cycle.

- Summary retention, model-free: is the planted literal present in the summary text.
- Probe recall: exact, case-sensitive match on the literal in the answer, by position (front, mid, tail) and by cycle.
- Trap errors: the wrong literal appears, or a concrete value is given for the never-stated item.
- Per cycle: summary tokens, compaction output tokens, validation retries, plain chunks, failures.

Part B, cache and cost. The same segments replay on a scripted clock, with a six-minute gap after some segments and none after others, and compaction is left to the trigger. The baseline arm uses today's ratio trigger (about 800k on a 1M window), the candidate the dual trigger.

- Cache hit rate: `cacheRead / (cacheRead + cacheWrite + uncached input)` over main-agent requests, from provider usage.
- Cache-read tokens on the first request after each compaction.
- Total cost in USD from catalog prices, split into main requests and compaction requests.

Runs: three seeds, both arms, at least one explicit-breakpoint provider and one automatic-prefix provider, each with a 1M-window model. Reports give the mean and the range. Raw usage stays under `packages/evals/.eval/` and is never committed. A `--max-usd` guard stops a run. A faux-provider variant with scripted summarizer answers runs in CI and checks the mechanical metrics without spending tokens.

Gate for flipping the default:

- Retention after capture is exact: a planted item present in a chunk at cycle k is present at cycle 6, in every run.
- Capture rate, front-position probe recall at cycle 6 and trap errors are no worse than the baseline, and the reversed-decision and completed-todo traps score zero errors.
- No compaction fails on the output cap.
- First-request cache reads after compaction are higher than the baseline, and total cost is not higher.

## 8. Phased PR plan

| PR | Content | Behaviour change |
|---|---|---|
| P0 | This document, the models and the runner under `spec/compaction/`; `tla` as an exactly pinned dev dependency (a lockfile change that needs the usual approval); script test on `main` | None |
| P1 | Chunk core as one pure module shared by both compaction paths (schema and validator, merge, cap, renderer, log reader, anchor). Proposed home: `packages/agent/src/harness/compaction/chunks/`, since `packages/coding-agent` already depends on that package. The models import it and the spec copy is removed. Unit and property tests | None, nothing calls it |
| P2 | Chunk generation in core compaction behind `compaction.strategy`: prompt, two-layer validation, one retry, plain chunk; split turn as two chunks; `details.chunkLog`; multi-block rendering | Opt-in |
| P3 | Builtin policy extension: chunk prompt variant, fallback appends a plain chunk, background chunk with compare-and-append, task intent from the anchor | Opt-in |
| P4 | Dual trigger for windows above 512k, idle cold timer, ceiling priority rule, settings and docs | Opt-in |
| P5 | Provider cache alignment: breakpoint on the last sealed chunk, measured with benchmark Part B | Opt-in |
| P6 | Agent harness parity (`packages/agent/src/harness/compaction/compaction.ts`) | Opt-in |
| P7 | Benchmark in `packages/evals` and the faux smoke variant; results posted on the tracking issue | None |
| P8 | Default flips to `append-only` once the gate holds; changelog entry | Default |

Every PR adds a change fragment, covers the upstream-owned paths it touches in the nearest `changes.md`, runs the real-CLI QA, keeps each new file under 250 lines of code, and credits @DevNewbie1826 in its body. Removing the rewrite path is a separate decision after P8.

## 9. Acceptance criteria

- With `compaction.strategy: "append-only"`, no summarization request carries an earlier summary for rewriting, and each compaction entry's `summary` starts with the previous entry's `summary` unless a bound forced a head rollup.
- The properties of section 5.2 pass in the tla-ts suite on `main` and as property tests over real chunk text.
- After every compaction the summary is at or below 60% of the window, and every evicted item is in the ledger and counted in the summary.
- Two malformed answers in a row produce a plain chunk and the session continues.
- A legacy session compacts without any model rewriting its old summary, and a new entry parses under the current reader.
- On windows above 512k, nothing compacts during an active turn below the ceiling, and the idle trigger fires only after the cache TTL has passed with the context above the floor.
- The default flips only after the benchmark gate of section 7 holds.
- Every PR credits @DevNewbie1826.

## 10. Open questions

1. Superseded items stay visible until a rollup, so the reader model must apply the reading rules. The benchmark's reversed-decision and completed-todo traps measure this.
2. A 60% cap allows a 600k-token summary on a 1M window. It is a cap, not a target; the benchmark reports summary size per cycle.
3. The provenance check may reject honest facts whose literal the model altered. The retry and the demotion to opaque text bound the cost; the benchmark reports the rate.
4. Explicit-breakpoint providers have four markers. P5 decides which existing marker yields.
5. Smaller windows run closer to full under the ceiling trigger, so P4 starts above 512k.
6. Evicted items are recoverable from the session file only by hand.

## 11. Related issues

#8307 (pinned brief, closed), #8585 (`length` stop fails the summary, closed), #8542 (`$` patterns in `previousSummary`, closed), #2901 (thresholds evaluated only at turn boundaries), #5506 (speculation lead on 1M windows), #2942 (ladder for a summary that keeps failing), #7067 and #7074 (speculative settings), #7686 (no usage record for compaction calls), #3338 (prompt-length characterization tests), #7497 and #6419 (prompt-cache misses).
