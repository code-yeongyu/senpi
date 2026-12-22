# Reproduce TLA-ts counterexamples

From the repository root with Node.js 24 or later, use the checker version pinned in `.github/workflows/review-evidence.yml`:

```sh
tool=$(mktemp -d)
npm --prefix "$tool" install --ignore-scripts --no-save tla@0.0.24
export TLA_PACKAGE_PATH="$tool/node_modules/tla/dist/index.js"
node scripts/check-tla-mutations.mjs
```

The command checks the unmodified graph first, then checks each fault independently with one worker. The current suite uses the compiler default `CHECK_DEADLOCK FALSE`; it does not establish deadlock freedom. Each fault changes a single transition in memory. Each line names the violated invariant and shows the actions that reach it. An unexpected property, a trace without the expected final action, a surviving fault or a checker error fails the command. No working tree files change.

When registering a model, add at least one row to `faults` in the script: a unique transition fragment, its faulty replacement, the expected invariant and the action that exposes the violation. A missing, ambiguous or obsolete target fails the run. Do not mutate an invariant. To inspect the clean graphs separately, run `node scripts/ci/review-evidence.mjs --all`.

## Model boundaries

The checks establish that specific faults are observable, not that all invariants are live or that every run terminates. A stable or terminal state below need not be reached under every schedule.

| Model | Bounded scenario and stopping point | Injected fault |
| --- | --- | --- |
| `prune-prefix` | Three old messages and one protected request, unit costs. Stop when the cut is published. | Cut the protected request at zero budget. |
| `queue-admission` | One retry wait, one person input and an automatic peer under Stop. Abort with keepQueued resumes at idle. Stop also needs RPC release, in either order. End idle after withdrawal or finish the admitted turn, without lifting Stop. | Deliver twice or not at all, skip either gate, omit the admission hold or parking, or start after withdrawal. |
| `extension-import-edits` | Follow each of five source units through sorted, disjoint edits of width one or two, with replacements of either width. Stop after appending the suffix. No interleaving inside synchronous preparation. | Advance the source cursor by replacement length or advance the output by source width. |
| `eval-transfer-combined` | One interrupted cell, two waiters and one arrival. Close, remain unavailable after failure or drain on the new interpreter. Completion requires a separate action. | Requeue the interrupted cell. |
| `monitor-restore-combined` | Two file watches and one buffered event source across at most one clean restart. The event source may exit; park and attach can repeat. | Register a muted file as listening. |
| `mcp-reconnect-combined` | One breaker window, one manual reset and one delayed failure. Suspension stops automatic retries; disposal disables reconnects. | Allow a sixth attempt. |
| `mcp-catalog-combined` | One name, two bindings, one reconnect and permanent removal. Shutdown ends registration; late lists can still finish. | Demote a promoted tool on refresh. |
| `rpc-retirement` | Two successful callers with no reopen. Stop after both replies. | Write a marker even when one exists. |
| `rpc-identity-queue` | Three clients, two files, one durable identity. Each request can attach, roll back or release. | Ignore a live identity conflict. |
| `rpc-stdout-deltas` | One compact delta, one invalid update and one raw event. A provider mutation, callbacks, replies and drains can interleave until shutdown. | Read live usage at flush or schedule shutdown on enqueue. |
| `lifecycle-retry` | Three same-model waits and at most one zero-delay fallback wait after threshold compaction. Either wait can be cancelled or blocked before scheduling. Final admission can reject a scheduled retry before dispatch. Children may finish after idle. | Keep a stale prediction, count a call at selection, carry the old attempt across a switch, or schedule after cancellation or blocked compaction. On rejection, count a call, keep the attempt, leave the wait visible, or leak the failed response to the next request. |
| `shell-resolve` | One machine setup and one of four callers. Resolution freezes the old and new answers. | Accept an unavailable bundle in explicit mode. |
| `shell-pin-chain` | Two architectures, two prebuild runs, two candidate versions and up to two tag moves. One publisher at a time. npm's scan can pass, hold or block each architecture. Release completes once. | Build from the movable tag, publish an untested run, publish a version npm already accepted, promote before npm serves both architectures, promote another commit. |
| `shell-prebuild-gate` | Two architectures, one scan and two conformance legs each. The signature update can fail on its own. Excludes what the scan or a case checks. | Upload without a clean scan, let a failed update end the job, reject the WSL launcher, accept a foreign bash, accept a leg that is not full. |
| `shell-timeout` | One command, one descendant, one deadline. Excludes real time and the Windows job implementation. | Resume before the job assignment, leave a refused start suspended, report a status without an exit. |
| `file-mutation-queue` | One canonical key shared across callers. A holds the lock, B and C can register and abort. A refused slot passes on only after its predecessor finishes. Excludes path resolution, multi-key ordering and microtask timing. | Skip a predecessor, pass a refused slot early or never, admit a rejected caller, drop a newer tail, miss a queued or arriving waiter, free a stuck holder or let a stale release clear a later mark. |
| `watcher-reload` | One change for A, B and C. B may close or defer to the back on its next idle edge. Each slot ends on settlement or timeout, even if the task never finishes. Excludes subsequent edits, vetoes and handoffs. | Overlap live slots, free a successor on late settlement, retain a timed-out slot, cancel its task or lose its warning, start B while busy or closed, lose the deferred change or retry before C. |
| `socket-drain-handoff` | Two unkeyed records fit one socket's budget. A prior write can block the sink. Loop exit and finalization are separate. The drain can wait indefinitely for backpressure, become idle or close. Excludes stalls, overflow, barriers and recovery. | Reverse queued records, mischarge a shift, start a second drain, admit writes after close or omit the finalizer's rearm. |
| `tool-child-lifecycle` | One bootstrap attempt, one advertised inline job with a deadline, responsive pings. A failed start ends the attempt; on a live child, settlement can precede timer cleanup or exit. Timer actions check order, not elapsed time. No respawn, process cleanup or payload transport. | Admit a stale hello or pre-aborted job, lose timer ownership, duplicate or drop an earlier cancel, ignore acknowledgement, kill before TERM, settle a late reply twice or omit exit rejection. |
| `session-reload` | Two requests on one session, sequential veto checks, possibly overlapping admission and rebuild. A rejected load restarts the old runner. Disposal skips queued work but permits an in-flight load to finish. Excludes trust changes and post-install failures. | Skip a busy check, veto or barrier, bypass the tail, start after disposal, retire a stale runner, omit recovery or poison the next rebuild. |
| `bun-runtime-reexec` | One launcher configuration. Either stay in the current runtime or terminate the parent after one handoff. | Suppress eligible reexec, reject trusted old Bun, reject unknown pins, hand off on stay, omit parent exit or run the local CLI after handoff. |
| `tui-lifecycle` | At most two acquisitions of a writable terminal. Release to the shell, suspend or exit. | Disable raw mode even when it was already set. |
| `tui-frame` | Two rows with optional synchronization. A frame can be superseded, committed or stopped. | Address one column past the end of a frame. |
| `tui-history` | One visible row, two selectable sources and one pending copy. Transcript exit replays history once. | Replay history on every exit. |
| `streaming-reveal` | One append-only head at a time, up to four visible graphemes, with optional leading space, hidden or visible thinking. A tick grants one unit, not wall time. Stop and restart, or flush on a tool, smoothing off or message end. | Drop the preview, miss a shared update, overwrite the paced head, spend the reserve early, stop the timer on preview or skip the final paint. |
| `session-order` | Mixed user/assistant/toolResult/custom message ends, two ticket admissions, delayed asynchronous settlement after each synchronous emission-order flush, and a dedup set. A crash may occur before either boundary. | Skip the first full flush (partial-flush inversion) or bypass the dedup set (duplicate persisted message end). |
| `todo-call-resolve` | One three-task list (four setups) and one call shape, then one repeatable shape. Each call freezes both the legacy and the resolver's effect, whether a guess was made, the note, the runnable recovery and the pre-call statuses. | Drop a call's effect, change an unnamed task, remove by a near-matched phase, clear the list on a lone blank rm target, change state on refusal or apply a bad multi-target call, note without guessing, carry an unrunnable recovery, double the in-progress pointer (also on a start with a redundant phase), or reopen a completed task. |
| `eval-binding-lifecycle` | One kernel generation signal across explicit resets, implicit restarts (at most two) and cell dispatches. A replacement must abort the prior signal and issue a fresh distinct one before dispatch. | Omit the signal reset on an implicit restart. |
| `prepare-child-lifetime` | One parent launch and one runtime-snapshot prepare child across spawn-to-arm, catchable signal join, and uncatchable parent SIGKILL pipe-EOF/PDEATHSIG termination. | Let parent exit catchably without joining child, or let child skip ppid re-check after arming. |
| `startup-prepare-lifecycle` | One launch across Node or Bun, cold or warm snapshot, mode or one-shot output entry, programmatic or inherited compile cache, prepare-child marker, descriptor/inspector guard, and fresh/settled user, staging, or finalized-snapshot extension source through snapshot, prepare, mode/output boundary, and exit. | Allow Bun to spawn a serialized prepare child, allow a prepare child to recurse, omit Bun's pre-boundary compile-cache flush, skip pre-output flush on one-shot commands with inherited compile cache (#9252), treat fresh staging files as stable, or fail to settle finalized-snapshot identity immediately. |

## Cross-reference (prepare-child lifetime, #9368 + #9369)

- `specs/tla/startup-prepare-lifecycle.tla.ts` (#9368, Fixes #9215) enforces that Bun's cold startup path takes the in-process compile-cache route and spawns 0 `prepare-child` processes.
- `specs/tla/prepare-child-lifetime.tla.ts` (#9369, Fixes #9254) enforces the parent-lifetime binding invariant (**0 `prepare-child` processes alive after parent exit**, including `SIGKILL` and spawn-to-arm `ppid` mismatch) for every path that still spawns `prepare-child` (Node cold/warm, Bun warm, non-snapshot).
- Together, the two specs close every cold/warm startup path across both runtimes.
