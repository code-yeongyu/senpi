#!/usr/bin/env node
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { isAbsolute } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";

// #9118: Change one transition at a time. Require both the invariant and the action that exposes the fault.
const faults = {
	"fatal-trap-exit": [
		["withoutTrap.add(importer);", "", "noTrapListener", "load"],
		["withoutTrap.add(importer);", 'if (importer === "lock") withoutTrap.add(importer);', "noTrapListener", "load"],
		["withoutTrap.add(importer);", 'if (importer !== "pluginCopy") withoutTrap.add(importer);', "noTrapListener", "load"],
	],
	"cache-warm-precompact": [
		["if (revision !== snapshotRevision) {", "if (false) {", "NoLostUserMessages", "deadline"],
		["rawThrough = snapshotRawThrough", "rawThrough = snapshotRawThrough - 1", "NoLostUserMessages", "deadline"],
		["notices++", "notices += 2", "SingleNotifyPerSwap", "deadline"],
		["\twarmIssued = 0", "\twarmIssued = warmIssued", "FreshStretchResetsCount", "nextIdleStretch"],
		["summaryIssued++", "summaryIssued += 2", "SummaryBound", "resolveWarm"],
		['phase = "compacted"', 'phase = "waitWarm"', "NoPingsAfterSummary", "deadline"],
	],
	"desktop-startup": [
		["!pending || held || stopped", "!pending || stopped", "controlsFirst", "reopen"],
		["closing || observed !== epoch", "closing", "noStaleRelease", "release"],
		["!held || closing || observed", "!held || observed", "stopWins", "endClose"],
	],
	"prepare-child-lifetime": [
		[
			"if (parent !== \"joiningChild\" || child !== \"exited\") return",
			"if (parent !== \"joiningChild\") return",
			"invariant_catchableExitReapsChildFirst",
			"parentExitsAfterJoin"
		],
		[
			"if (child !== \"arming\" || !watchdogArmed) return",
			"if (child !== \"arming\") return",
			"invariant_workNeedsArmedWatchdog",
			"childStartsWork"
		],
		[
			"if (parent === \"sigkilled\") {",
			"if (false) {",
			"invariant_noWorkStartsAfterParentDeath",
			"childStartsWork"
		]
	],
	"eval-binding-lifecycle": [
		[
			"  kernelEpoch++\n  resetKernel()\n}\n\nexport function admitCell()",
			"  kernelEpoch++\n}\n\nexport function admitCell()",
			"dispatchedWithStaleKernel",
			"runCellAndDispatch",
		],
	],
	"log-rotation-lock": [["if (guard !== \"none\") return;", "if (false) return;", "atMostOneRotator", "procCAcquiresAfterCleanup"]],
	"message-facts": [
		["  text++\n  known = nothing\n}\n\nexport function messageEnd", "  text++\n}\n\nexport function messageEnd", "totalUsesTheTextItPrices", "totalOfMessage"],
		["  phase = \"ending\"\n  known = nothing\n", "  phase = \"ending\"\n", "totalUsesTheTextItPrices", "totalOfMessage"],
		["  released = true\n  known = nothing\n", "  released = true\n", "nothingKeptWhileReleased", "bodyReleased"],
		["  released = false\n  known = nothing\n", "  released = false\n", "totalUsesTheTextItPrices", "totalOfMessage"],
		["released || text >= 5) return\n  text++\n  known = nothing\n", "released || text >= 5) return\n  text++\n", "totalUsesTheTextItPrices", "totalOfMessage"],
		["  text++\n  known = nothing\n  mirrorKnown = nothing\n", "  text++\n  known = nothing\n", "totalUsesTheTextItPrices", "totalOfMirror"],
		["  cloneText = held()\n  cloneKnown = nothing\n", "  cloneText = held()\n", "totalUsesTheTextItPrices", "totalOfClone"],
		["  cloneBusy = false\n  cloneKnown = nothing\n", "  cloneBusy = false\n", "totalUsesTheTextItPrices", "totalOfClone"],
	],
	"idle-picture-rows": [
		["if (!hasResult) interrupted = true;", "", "idleSessionAsksForNoFrames", "processEndsAndSessionIsResumed"],
		["if (rowsOf === picture) return;", "", "unchangedPictureIsReadOnce", "frame"],
		["if (rowsOf === picture) return;", "if (rowsOf !== 0) { stale = rowsOf !== picture; return; }", "shownPictureIsCurrent", "frame"],
	],
	"prune-prefix": [["cut < 3", "cut < 4", "keepRequest", "advance"]],
	"responses-stream-parse": [["parsed = raw", "parsed = raw.slice(0, -1)", "parsedMatchesPrefix", "append"]],
	"queue-admission": [
		["deliveries++", "deliveries += 2", "neverDuplicateDispatch", "dispatch"],
		["deliveries++", "", "dispatchConsumesInput", "dispatch"],
		["settlements === 0 || !released", "!released", "keptInputGetsOwnTurn", "releaseKeptInput"],
		["settlements === 0 || !released", "settlements === 0", "keptInputGetsOwnTurn", "admit"],
		["admissionHeld = true", "admissionHeld = false", "heldUntilRelease", "admit"],
		['automatic = "parked"', "", "automaticStaysHeld", "releaseKeptInput"],
		['if (input !== "withdrawn")', "if (true)", "withdrawalWins", "releaseKeptInput"],
		["released = true", "released = true; return", "keptInputStarts", "releaseKeptInput"],
		["admissionHeld = true", "admissionHeld = true; return", "keptInputStarts", "admit"],
	],
	"queued-input-record": [
		['if (input === "queued" && work === "idle"', 'if (false && input === "queued" && work === "idle"', "noStrandedInput", "checkQueue"],
		[' && otherStart !== "pending") deliver()', ") deliver()", "checkLeavesPendingStart", "checkQueue"],
		["  deliveries++\n", "  deliveries += 2\n", "deliveredAtMostOnce", "lastLook"],
	],
	"shell-path-question": [
		["approved = yes", "approved = false", "opensOnlyWhatWasAnswered", "answer"],
		["phase = asks ?", "phase = false ?", "opensOnlyWhatWasAnswered", "finish"],
	],
	"extension-import-edits": [
		["cursor = end", "cursor = start + replacement", "originalCoordinates", "edit"],
		["length += replacement", "length += width", "positionPreserved", "publish"],
	],
	"rpc-wake-queued-prompt": [
		["if (wakeClaim)", "if (false)", "queuedAckIsImmediate", "plainPrompt"],
		[
			"export function finishWake() {\n\tif (phase !== \"wake-running\") return;\n\tif (plainQueued && !stdioAckDelivered) return;\n\tphase = \"done\";\n\twakeClaim = false;\n\tif (plainQueued) {\n\t\tpromptDispatches++;",
			"export function finishWake() {\n\tif (phase !== \"wake-running\") return;\n\tif (plainQueued && !stdioAckDelivered) return;\n\tphase = \"done\";\n\twakeClaim = false;\n\tif (plainQueued) {\n\t\tpromptDispatches += 2;",
			"promptRunsExactlyOnce",
			"finishWake",
		],
		[
			"export function failWakeBeforeAdmit() {\n\tif (phase !== \"wake-admitting\") return;\n\tif (plainQueued && !stdioAckDelivered) return;\n\tphase = \"done\";\n\twakeClaim = false;\n\tif (plainQueued) {\n\t\tpromptDispatches++;\n\t\tplainQueued = false;\n\t}",
			"export function failWakeBeforeAdmit() {\n\tif (phase !== \"wake-admitting\") return;\n\tif (plainQueued && !stdioAckDelivered) return;\n\tphase = \"done\";\n\twakeClaim = false;\n\tif (false) {\n\t\tpromptDispatches++;\n\t\tplainQueued = false;\n\t}",
			"promptRunsExactlyOnce",
			"failWakeBeforeAdmit",
		],
		[
			"export function finishWake() {\n\tif (phase !== \"wake-running\") return;\n\tif (plainQueued && !stdioAckDelivered) return;",
			"export function finishWake() {\n\tif (phase !== \"wake-running\") return;\n\tif (false) return;",
			"queuedAckReachesStdio",
			"finishWake",
		],
	],
	"eval-transfer-combined": [['x = "interrupted"', 'x = "queued"', "noReplay", "death"]],
	"monitor-restore-combined": [["pausedA = userMute", "pausedA = false", "firstSnapshotIsAccurate", "registerA"]],
	"mcp-reconnect-combined": [["attempts === 5", "attempts === 6", "breakerBound", "automatic"]],
	"mcp-catalog-combined": [['promoted ? "active" : "stub"', '"stub"', "promotionSurvivesRefresh", "finishList"]],
	"rpc-retirement": [["if (!marked)", "if (true)", "oneMarker", "lockedRecord"]],
	"rpc-open-lock": [
		['const design: Design = "fixed"', 'const design: Design = "shipped"', "loadedSessionIsReachable", "laterOpenTimesOut"],
	],
	"rpc-identity-queue": [["failed || conflict", "failed", "oneLiveFile", "resolvePath"]],
	"rpc-stdout-deltas": [
		["writtenUsage = frozenUsage", "writtenUsage = liveUsage", "snapshotAtEnqueue", "flush"],
		["invalidPending = true", "{ invalidPending = true; shutdownQueued = true }", "errorBeforeShutdown", "shutdown"],
	],
	"lifecycle-retry": [
		["active && predicted", "predicted", "settledRunHasNoPhantomRetry", "idle"],
		["attempt = 1", "attempt = 1; calls++", "scheduleBeforeDispatch", "decide"],
		["attempt = 1", "attempt++", "retryBudget", "decide"],
		[
			'interruption = "cancelled"',
			'interruption = "cancelled"; schedules++; phase = "scheduled"; return',
			"interruptedWaitStops",
			"cancel",
		],
		[
			'interruption = "blocked"',
			'interruption = "blocked"; schedules++; phase = "scheduled"; return',
			"interruptedWaitStops",
			"revalidate",
		],
		["rejected = true", "rejected = true; calls++", "rejectionStopsDispatch", "rejectAdmission"],
		["rejected = true", "rejected = true; attempt = parked ? 1 : waits", "retryBudget", "rejectAdmission"],
		["rejected = true", "rejected = true; waiting = true", "visibleWait", "rejectAdmission"],
		["rejected = true", "rejected = true; pendingResponse = true", "responseOwnedBySchedule", "rejectAdmission"],
	],
	"shell-resolve": [['return bundled === "ok" ? "bundled" : "error"', 'return "bundled"', "onlyVerifiedArtifactRuns", "resolve"], ...[["git", "missingShellIsReinstalledFirst"], ["reinstall", "unusableShellIsReplacedFirst"]].map(([first, rule]) => ['return bundled === "absent" ? "reinstall" : "git"', `return "${first}"`, rule, "resolve"])],
	"shell-pin-chain": [
		["built[arch] = pinned", "built[arch] = tagAt", "publishedMatchesPin", "publish"],
		['  if (green[from] === "none") return\n', "", "npmBytesWereTested", "npmPublish"],
		['  if (npm.x64 !== "none" || npm.arm64 !== "none") return\n', "", "publishedOnce", "npmPublish"],
		['  if (scan.x64 !== "available" || scan.arm64 !== "available") return\n', "", "promotionNeedsBothAvailable", "mergePin"],
		["  if (commit !== conformedOn) return\n", "", "promotionRecordsTestedCommit", "mergePin"],
	],
	"tui-lifecycle": [["raw = savedRaw", "raw = false", "shellRestored", "emergency"]],
	"tui-frame": [["col = boundary < frameWidth ? boundary + 1 : frameWidth", "col = boundary + 1", "cupInBounds", "positionCursor"]],
	"tui-history": [["if (transcript) nativeReplays++", "nativeReplays++", "historyOnce", "exit"]],
	"tui-footer-scroll": [["if (viewportTop - prevViewportTop !== lineCountDelta) plan = false", "if (false) plan = false", "noContentBelowFooter", "queueBatch"]],
	"file-mutation-queue": [
		['if (previous[id] === "b" && !released.b) return', "", "fifo", "turn"],
		["relay[id] = true", "free(id)", "fifo", "abort"],
		["relay[id] = true", "", "noStrandedSlot", "abort"],
		["relay[id] = false", "relay[id] = false; return", "noStrandedSlot", "turn"],
		[
			'if (caller[id] === "waiting") caller[id]',
			'if (caller[id] === "waiting" || rejected(id)) caller[id]',
			"rejectionIsFinal",
			"turn",
		],
		['if (tail === id) tail = "none"', 'tail = "none"', "newestSlotOwnsTail", "release"],
		['if (stuck !== "none") reject(id, "stuck")', "", "stuckRefusesWaiters", "register"],
		['if (caller.b === "waiting") reject("b", "stuck")', "", "stuckRefusesWaiters", "markStuck"],
		["stuck = id", "stuck = id; free(id)", "retainedUntilRelease", "markStuck"],
		['  stuck = "none"', "", "stuckOwnsLock", "release"],
		["if (!holds(id)) return", 'if (!holds(id) && caller[id] !== "finished") return', "stuckOwnsLock", "release"],
	],
	"watcher-reload": [
		['if (owner !== "none") return', "", "slotMatchesLiveTask", "take"],
		['if (owner === id) owner = "none"', 'owner = "none"', "slotMatchesLiveTask", "settle"],
		["warnings++", "warnings++; return", "slotMatchesLiveTask", "timeout"],
		["warnings++", "warnings++; active[id] = false", "startedTasksAccountedFor", "timeout"],
		["warnings++", "", "logEachOverrun", "timeout"],
		["if (closed) return", "", "closedNeverStarts", "take"],
		["if (busy) deferred = true", "if (false) deferred = true", "busyNeverStarts", "take"],
		["if (deferred) retryQueued = true", "", "preserveChange", "idle"],
		['if (next === "c")', 'if (next === "c" && !retryQueued)', "retryFollowsC", "take"],
	],
	"socket-drain-handoff": [
		["if (!closed && queuedA)", "if (!closed && queuedA && !queuedB)", "fifo", "resume"],
		["bytes -= 2", "bytes--", "chargedOnlyWhileQueued", "resume"],
		["if (drains === 0) start()", "start()", "singleDrain", "enqueue"],
		["closed = true", "closed = false", "noWritesAfterClose", "enqueue"],
		["if (!closed && (queuedA || queuedB)) start()", "", "noStrandedRecord", "finalize"],
	],
	"tool-child-lifecycle": [
		['outcome === "compatible"', 'outcome === "compatible" || outcome === "stale"', "startupResolves", "ready"],
		[" || alreadyAborted", "", "dispatchExactlyWhenReady", "run"],
		["owned = true", "owned = pending", "timersStayReachable", "deadline"],
		["if (cancels !== 0) return", "if (cancels > 1) return", "oneCancel", "deadline"],
		["expired = true", "expired = true; stopTimers()", "unacknowledgedEscalates", "deadline"],
		["acknowledged = true", "acknowledged = true; return", "cancellationStops", "cancelAck"],
		["termSent = true", "killSent = true; stopTimers(); return", "orderedSignals", "termDue"],
		["replySeen = true", "replySeen = true; pending = true", "singleSettlement", "reply"],
		["if (pending) settle()", "if (pending && expired) settle()", "pendingUntilTerminal", "exit"],
	],
	"streaming-reveal": [
		["shown = paced < preview ? preview : paced", "shown = paced", "firstAnswer", "begin"],
		["target(shared ? 0 : units)", "if (!shared) target(units)", "firstAnswer", "append"],
		['if (phase !== "streaming") shown = total', "shown = total", "boundedPreview", "append"],
		['if (!timer || buffer === "waiting") return', "if (!timer) return", "reserveHeld", "tick"],
		["timer = paced < total", "timer = shown < total", "timerTracksBacklog", "append"],
		['if (boundary === "end") syncTrailingText()', 'if (boundary === "end") return', "completeAtBoundary", "flush"],
	],
	"session-client-attach": [
		["const SubscribeFirst = true", "const SubscribeFirst = false", "Converged", "recvB"],
		["const FilterByMarker = true", "const FilterByMarker = false", "Contiguous", "recvB"],
		["const AtomicClaim = true", "const AtomicClaim = false", "AnsweredOnce", "hostApplyB"],
		["const ResyncOnReconnect = true", "const ResyncOnReconnect = false", "Converged", "connectB"],
		["const DedupPrompt = true", "const DedupPrompt = false", "PromptOnce", "hostPromptB"],
		["const BroadcastSettle = true", "const BroadcastSettle = false", "NoGhostDialog", "recvB"],
	],
	"session-order": [
		['if (phase !== "first-ready" || crashed) return;\n\tflushPending();', 'if (phase !== "first-ready" || crashed) return;\n\t// skipped flush', "providerOrderMatchesReplay", "consumeSecondTicket"],
		['if (persistedSet.includes(value)) return;', 'if (false) return;', "noDuplicateWrites", "settleAlreadyFlushedMessageEnd"],
	],
	"session-stream-cut": [
		["const SeedFromReplay = true", "const SeedFromReplay = false", "completePrefix", "install"],
	],
	"session-reload": [
		["if (!busy)", "if (true)", "busySkipsVeto", "request"],
		["gate = busy || cancelled", "gate = cancelled", "everyRequestAccountedFor", "afterVeto"],
		["gate = busy || cancelled", "gate = busy", "everyRequestAccountedFor", "afterVeto"],
		["if (busy) return", "", "everyRequestAccountedFor", "admit"],
		[" || running !== 0", "", "serialRebuild", "begin"],
		["if (disposedAt >= 0)", "if (false)", "noStartAfterDisposal", "begin"],
		["captured = current", "captured = 1", "retireCurrent", "finish"],
		["if (shut === 1) recovered++", "", "shutRunnerIsAnswered", "finish"],
		["if (shut === 1) recovered++", "recovered++", "shutRunnerIsAnswered", "finish"],
		['  tail = "ready"', '  tail = loadFailed ? "rejected" : "ready"', "tailAcceptsNext", "finish"],
		["work++", "", "barrierCoversTail", "admit"],
	],
	"tool-declaration-reconcile": [
		["if (cached === 0) serializations++", "serializations++", "checkpointBound", "reverse"],
	],
	"bun-runtime-reexec": [
		['  decideReexec()', '  stay("bun-not-found")', "eligibleNodeReexecs", "decide"],
		['!trusted && bun !== "current"', 'bun !== "current"', "eligibleNodeReexecs", "decide"],
		['if (bun === "missing")', 'if (bun === "missing" || pin === "unknown")', "eligibleNodeReexecs", "decide"],
		[' || decision !== "reexec" || terminated', " || terminated", "stayNeverHandsOff", "handoff"],
		["terminated = true", "terminated = false", "reexecTerminates", "handoff"],
		[
			'if (phase !== "decided" || decision !== "stay")',
			'if (phase !== "terminated" && (phase !== "decided" || decision !== "stay"))',
			"exclusiveExecution",
			"runLocal",
		],
	],
	"todo-call-resolve": [
		[
			'  } else if (shape === "doneA") {\n    if (oa === "none") refuse("view")\n    else { namedA = true; carriedA = true; a = "completed"; nextPromote() }',
			'  } else if (shape === "doneA") {\n    if (oa === "none") refuse("view")\n    else { namedA = true; carriedA = true; a = "pending"; nextPromote() }',
			"workingCallsUnchanged",
			"call",
		],
		[
			'  } else if (shape === "doneItems") {\n    inferred = true; guessed = true; noted = true\n    if (oa === "none") refuse("view")\n    else { namedA = true; carriedA = true; a = "completed"; nextPromote() }',
			'  } else if (shape === "doneItems") {\n    inferred = true; guessed = true; noted = true\n    if (oa === "none") refuse("view")\n    else { namedA = true; carriedA = true; a = "completed"; b = "completed"; nextPromote() }',
			"guessChangesOnlyNamed",
			"call",
		],
		[
			'  } else if (shape === "doneTaskArray") {',
			'  } else if (shape === "doneTaskArray") {\n    noted = true',
			"noteIffGuessed",
			"call",
		],
		[
			'  } else if (shape === "rmNear") {\n    refuse("view")',
			'  } else if (shape === "rmNear") {\n    inferred = true; guessed = true; noted = true; explicitRm = true; namedA = true; a = "none"',
			"guessNeverRemovesOrReplaces",
			"call",
		],
		[
			'  } else if (shape === "rmNearPhase") {\n    // rm naming phase P1 with a typo: near-matching never applies to rm.\n    refuse("view")',
			'  } else if (shape === "rmNearPhase") {\n    // rm naming phase P1 with a typo: near-matching never applies to rm.\n    inferred = true; guessed = true; noted = true; explicitRm = true; namedA = true; namedB = true; a = "none"; b = "none"; nextPromote()',
			"guessNeverRemovesOrReplaces",
			"call",
		],
		[
			'  } else if (shape === "rmSingleBlank") {\n    // rm with only a blank task (or only a blank phase): a missed target, never a bulk clear.\n    refuse("view")',
			'  } else if (shape === "rmSingleBlank") {\n    // rm with only a blank task (or only a blank phase): a missed target, never a bulk clear.\n    refuse("view"); a = "none"; b = "none"; c = "none"',
			"refusalsChangeNothing",
			"call",
		],
		[
			'    inferred = true; guessed = true; noted = true\n    if (oa === "none") refuse("view")\n    else {\n      explicitStart = true; namedA = true; carriedA = true\n      if (b === "in_progress") b = "pending"',
			'    inferred = true; guessed = true; noted = true\n    if (oa === "none") refuse("view")\n    else {\n      explicitStart = true; namedA = true; carriedA = true\n      if (b === "pending") b = "in_progress"',
			"singleInProgress",
			"call",
		],
		[
			'  } else if (shape === "doneMultiBad") {\n    if (oa !== "none") refuse("doneA")\n    else refuse("view")',
			'  } else if (shape === "doneMultiBad") {\n    if (oa !== "none") { a = "completed"; refuse("doneA") }\n    else refuse("view")',
			"refusalsChangeNothing",
			"call",
		],
		[
			'  } else if (shape === "doneMultiBad") {\n    if (oa !== "none") refuse("doneA")\n    else refuse("view")',
			'  } else if (shape === "doneMultiBad") {\n    if (oa !== "none") { a = "completed"; nextPromote() }\n    else refuse("view")',
			"multiTargetAllOrNothing",
			"call",
		],
		[
			'  } else if (shape === "doneNear") {\n    inferred = true; guessed = true; noted = true',
			'  } else if (shape === "doneNear") {\n    inferred = true; guessed = true; noted = false',
			"noteIffGuessed",
			"call",
		],
		[
			'  } else if (shape === "doneUnknown" || shape === "nearAmbiguous") {\n    refuse("view")',
			'  } else if (shape === "doneUnknown" || shape === "nearAmbiguous") {\n    refuse("doneA")',
			"everyRefusalCarriesRunnableCall",
			"call",
		],
		[
			'  } else if (shape === "startTwo") {\n    refuse("view")',
			'  } else if (shape === "startTwo") {\n    if (oa !== "none" && ob !== "none") { explicitStart = true; namedA = true; namedB = true; a = "in_progress"; b = "in_progress" }\n    else refuse("view")',
			"singleInProgress",
			"call",
		],
		[
			'    else { namedA = true; a = "completed"; nextPromote() }\n  } else if (shape === "doneItemsMulti") {',
			'    else { namedA = true; if (b === "in_progress") b = "pending"; a = "in_progress" }\n  } else if (shape === "doneItemsMulti") {',
			"completedNeverReopened",
			"call",
		],
	],
};

faults["longsession-compaction-retry-rpc"] = [
	['if (model === "primary" && primary503 && !fallbackTried) return', "if (false) return", "noCompaction503Wedge", "compactionFailTerminal"],
	['if (phase === "running" || phase === "compacting") {', 'if (phase === "compacting") { rpcSetModel = "refused_busy"; return }\n\tif (phase === "running") {', "setModelNeverRefusedBusyDuringCompaction", "rpcSetModelRequest"],
	['\tphase = "idle"\n\tif (rpcSetModel === "deferred") {\n\t\trpcSetModel = "applied"\n\t\tmodel = "fallback"\n\t}\n}\n\nexport function compactionFailTerminal', '\tphase = "idle"\n}\n\nexport function compactionFailTerminal', "deferredSetModelAppliesWhenIdle", "compactionSucceed"],
	["\treadProbes++\n\trehydratedByRead = false", "\treadProbes++\n\trehydratedByRead = true; rehydrated = true; blobsSpilled = false", "readOnlyProbeNeverRehydrates", "rpcGetStateProbe"],
	["\tcompactionFailed = true\n\trehydrated = false\n\tblobsSpilled = true\n\tpinnedAfterFailure = false", "\tcompactionFailed = true\n\tpinnedAfterFailure = true", "idleHasNoPinnedBlobs", "compactionFailTerminal"],
	["\tcooldownStuck = false", "\tcooldownStuck = true", "pressureNeverStucksCooldown", "hotCheckReleaseAndTrim"],
];

faults["credential-account-remove"] = [
	["accounts = accounts.filter((account) => account !== target);", "accounts = captured.filter((account) => account !== target);", "noRefreshLost", "commitRemove"],
];

faults["credential-change-visibility"] = [
	["if (recorded === store)", "if (true)", "answerSeesEarlierSave", "ask"],
	["if (seq[id] >= published)", "if (seq[id] === started)", "answerSeesEarlierSave", "publish"],
	["recorded = revision[id]", "recorded = store", "recordedNeverAhead", "publish"],
	['if (turn !== "idle" || store % 2 === 0) return', 'if (turn !== "idle") return', "removedSignInStartsNoTurn", "startTurn"],
	["turnKey = store\n", "turnKey = snapshot\n", "removedSignInStartsNoTurn", "startTurn"],
	["  store++\n", '  store++\n  if (turn === "running") turn = "cut"\n', "changeEndsNoTurn", "saveOrRemove"],
];

faults["startup-prepare-lifecycle"] = [
	['!alreadyPrepareChild && runtime !== "bun"', "!alreadyPrepareChild", "bunSkipsSerializedPrepare", "runPrepareStep"],
	["!hasDescriptorOrInspector && !alreadyPrepareChild", "!hasDescriptorOrInspector", "prepareChildNeverRecurses", "runPrepareStep"],
	["flushedBeforeBoundary = true;\n\t\tcoldCacheDirty = false;", "flushedBeforeBoundary = false;", "bunColdFlushesBeforeMode", "startMode"],
	['if (runtime === "bun" && coldCacheDirty)', 'if (runtime === "bun" && entryKind === "mode" && coldCacheDirty)', "bunNeverFlushesAfterOutput", "startMode"],
	['extIdentityStable = !extFresh || extSourceKind === "finalized-snapshot";', 'extIdentityStable = !extFresh || extSourceKind !== "user";', "userAndStagingFreshNeverStable", "startMode"],
	['extIdentityStable = !extFresh || extSourceKind === "finalized-snapshot";', 'extIdentityStable = !extFresh;', "finalizedSnapshotAlwaysStable", "startMode"],
];

faults["shell-prebuild-gate"] = [
	['build[arch] = scan[arch] === "clean" && facts[arch] === "known" ?', 'build[arch] = scan[arch] !== "detected" ?', "uploadNeedsCleanScan", "finishBuild"],
	["  update[arch] = outcome\n", '  update[arch] = outcome\n  if (outcome === "failed") build[arch] = "failed"\n', "scanAlwaysRuns", "updateSignatures"],
	['bash !== "other" && installed', 'bash === "none" && installed', "wslLauncherIsNotGit", "checkMachine"],
	['bash !== "other" && installed', "installed", "gitFreeLegHasNoGit", "runGitFree"],
	['gitFree.arm64 !== "full") return', 'gitFree.arm64 === "pending") return', "acceptedIsScannedAndConformed", "accept"],
];

faults["shell-proof-gate"] = [
	['diff === "shellFile" || diff === "shellLockEntry"\n  selected', 'diff === "shellFile"\n  selected', "mergedShellChangeIsProven", "merge"],
	['diff === "shellFile" || diff === "shellLockEntry"\n  selected', 'diff !== "unrelated"\n  selected', "unrelatedStartsNoWindows", "schedule"],
	['written === "lost" ? "missing"', 'written === "lost" ? "false"', "mergedShellChangeIsProven", "merge"],
	['full || selected !== "false" ? "running"', 'full || selected === "true" ? "running"', "conditionSkipsOnlyUnselected", "schedule"],
	['full || selected !== "false" ? "running"', 'selected !== "false" ? "running"', "conditionSkipsOnlyUnselected", "schedule"],
	['!full && selected === "false"\n  if', '!full && selected !== "true"\n  if', "mergedWithoutDecisionIsProven", "merge"],
	['!full && selected === "false"\n  if', '!full && selected !== "missing"\n  if', "mergedShellChangeIsProven", "merge"],
	['!full && selected === "false"\n  if', 'selected === "false"\n  if', "mergedFullSetIsProven", "merge"],
	['const passed = result.x64 === "passed" && result.arm64 === "passed"', 'const passed = result.x64 === "passed"', "mergedFullSetIsProven", "merge"],
];

faults["shell-install"] = [
	['if (promoted || npm !== "pinned") return', 'if (promoted || npm === "none") return', "installMatchesPin", "install"],
	['  if (version !== (promoted ? "pinned" : "none")) return\n', "", "installMatchesPin", "install"],
	['build = archive === expectedInArchive() ? "shipped" : "failed"', 'build = "shipped"', "shippedArchiveMatchesPin", "verifyArchive"],
	['  if (platform === "posix" || !pinAtBuild) return\n', '  if (platform === "posix") return\n  if (!pinAtBuild) {\n    build = "failed"\n    return\n  }\n', "untamperedBuildShips", "stage"],
	['if (shell !== "running" || first !== "none") return', 'if (shell === "none" || first !== "none") return', "upgradeBeganBesideShell", "installNext"],
	['row = onDisk === "new" ? "passed" : "failed"', 'row = "passed"', "passedUpgradeIsInstalled", "observe"],
	['  else if (aliveAfterFirst === "no") row = "failed"\n', "", "failedInstallKeptShell", "retry"],
	['  if (shell !== "ended") return\n', "", "retryNeedsNoShell", "retry"],
];

faults["windows-plain-command"] = [
	["  if (!started()) return\n  input = attempt", "  input = attempt", "inputReachesTheCommandThatRuns", "decide"],
	['  if (program === "running") program = "ended"\n', "", "stoppedLeavesNoProgram", "report"],
	["  if (killSent) return\n", "", "nothingStartsAfterAStop", "decide"],
	['  if (command !== "running") return\n  command = "ended"', '  if (command !== "running") return\n  command = "ended"\n  program = "ended"', "backgroundStays", "commandExits"],
];

faults["shell-background-work"] = [
	['  if (work === "inside") return\n  shell = "gone"', '  shell = "gone"', "insideWorkHasItsShell", "shellLeaves"],
	['  if (work === "starting") return\n', "", "programIsStartedBeforeTheShellLeaves", "shellDecides"],
	["    told = true\n", "", "stayingShellHasAnswered", "shellDecides"],
	['  if (shell !== "running" || script !== "done") return', '  if (shell !== "running") return', "answerNeedsTheScriptsEnd", "exitSeen"],
	['  endAll()\n  result = "stopped"', '  result = "stopped"', "stopLeavesNothing", "stop"],
	['  senpi = "gone"\n  endAll()', '  senpi = "gone"', "senpiLeavesNothing", "senpiEnds"],
];

faults["background-output"] = [
	["  if (!answered && sinceExit < 3) quiet = 0", "  if (!answered) quiet = 0", "answerHasABound", "timePasses"],
	['  own = "read"\n  answered = true', "  answered = true", "answerHoldsTheOwnOutput", "answer"],
	["  answered = true\n", '  answered = true\n  pipe = "closed"\n', "programCanGoOnPrinting", "programPrints"],
	["  answered = true\n", "  answered = true\n  tracked = false\n", "cleanUpFindsTheProgram", "cleanUp"],
];

faults["shell-timeout"] = [
	['  if (step !== "assigned") return', '  if (step !== "spawned") return\n  shellInJob = false', "noDescendantOutlivesDeadline", "deadlinePasses"],
	['    shell = "dead"\n    result = "internalFailure"', '    result = "internalFailure"', "failedStartRanNothing", "assign"],
	['  if (step !== "waiting" || shell !== "exited") return', '  if (step !== "waiting") return', "statusNeedsAnExit", "reportStatus"],
];

faults["windows-terminal-end"] = [
	['  graceOver = true\n  if (inJob) program = "ended"', '  graceOver = true', "everyTerminalReports", "waitsForever"],
	['  if (program === "running") inJob = true\n', "", "stopLeavesNoProgram", "report"],
	['  if (console !== "gone" || exit !== "none") return', '  if (console === "open" || exit !== "none") return', "reportedMeansNoConsoleHost", "report"],
	['  if (inJob && program === "running") program = "ended"\n', "", "stopLeavesNoProgram", "report"],
	['  if (console !== "closing" || !consoleHeld() || graceOver) return', '  if (console !== "closing" || graceOver) return', "detachedProgramStays", "graceEnds"],
];

faults["windows-stop-report"] = [
	['  shell = "ended"\n  lookup = "listing"', '  lookup = "listing"', "stoppedMeansGone", "reportLookup"],
	['  if (grandchildKnown) grandchild = "ended"\n', '  if (grandchildKnown) grandchild = "ended"\n  if (childKnown) {\n    lookup = "ended"\n    return\n  }\n', "stoppedMeansGone", "reportLookup"],
	['  lookup = grandchildNamed || strangerNamed ? "unattributed" : "ended"', '  lookup = strangerNamed ? "unattributed" : "ended"', "stoppedMeansGone", "reportLookup"],
	['    taskkillFailed = true\n    lookup = "listing"', '    lookup = "ended"', "stoppedMeansGone", "reportLookup"],
	['  if (child === "running") child = "ended"\n', "", "stoppedMeansGone", "reportOwned"],
	['  if (stop === "normal") {\n    stop = "forced"\n    return\n  }\n  if (stop === "timeout") answer', '  if (stop === "timeout") answer', "ownedStopDoubtsOnlyASurvivor", "graceEnds"],
	['  if (outcome === "failed") {\n    lookupFails()\n    return\n  }\n  if (taskkillFailed', '  if (outcome === "failed") {\n    lookupFails()\n    answer = "ended"\n    return\n  }\n  if (taskkillFailed', "failedLookupIsSaid", "listingAnswers"],
	['  cutOff = true\n  answer = "mayStillRun"', '  cutOff = true\n  answer = "ended"', "failedLookupIsSaid", "graceEnds"],
	['answer = lookup === "ended" ? "ended" : "mayStillRun"', 'answer = "mayStillRun"', "doubtHasAReason", "reportLookup"],
	['  lookup = grandchildNamed || strangerNamed ? "unattributed" : "ended"', '  lookup = grandchildNamed || strangerNamed ? "unattributed" : "ended"\n  grandchildNamed = false', "unattributedIsNamed", "listingAnswers"],
	['strangerNamed = stranger === "running" && strangerKind === "candidate"', 'strangerNamed = stranger === "running" && strangerKind !== "older"', "onlyCandidatesAreNamed", "listingAnswers"],
	['strangerNamed = stranger === "running" && strangerKind === "candidate"', 'strangerNamed = stranger === "running" && strangerKind !== "otherSession"', "onlyCandidatesAreNamed", "listingAnswers"],
	['  const linked = child === "running" || childKnown', '  const linked = child === "running"', "knownFamilyIsNeverDoubted", "listingAnswers"],
	['    childKnown = childKnown || child === "running"\n', '    childKnown = childKnown || child === "running"\n    strangerListed = stranger === "running"\n', "strangerIsNeverEnded", "taskkillAnswers"],
	['    stop = "forced"\n    shell = "ended"\n', '    stop = "forced"\n', "forcedStopEndsShellAtOnce", "graceEnds"],
	['if (stop === "normal" && shell === "running") {', "if (false) {", "answeredStopEndedShell", "graceEnds"],
	['    answer = "stillStopping"', '    cutOff = true\n    answer = "mayStillRun"', "answeredStopEndedShell", "graceEnds"],
	['  cutOff = true\n  answer = "mayStillRun"\n  stop = "done"', "  cutOff = true", "answerComesWithinTheGraces", "graceEnds"],
	['    cutOff = true\n    answer = "mayStillRun"\n  } else answer', '    answer = "ended"\n  } else answer', "stoppedMeansGone", "graceEnds"],
	['  if (outcome === "notStarted") {\n    lookupFails()', '  if (outcome === "notStarted") {\n    lookup = "ended"', "stoppedMeansGone", "reportLookup"],
];

faults["windows-job-start"] = [
	["  if (!messageSent) pipeEnded = true\n  decide()", '  if (!messageSent) pipeEnded = true\n  if (outcome === "none" && !sawStarted && !sawLaunchError && !stopped) startDirectly()\n  decide()', "commandRunsAtMostOnce", "senpiNoticesProcessGone"],
	['  else if (sawSupervisorError || !messageSent) startDirectly()\n  else outcome = "mayHaveStarted"', "  else startDirectly()", "commandRunsAtMostOnce", "readingTimeRunsOut"],
	['    report("started")\n    step = "watching"\n    return\n  }\n  report("lateError")', '    report("started")\n    step = "watching"\n    return\n  }\n  report("supervisorError")', "commandRunsAtMostOnce", "senpiReadsEndOfPipe"],
	['    report("started")\n    step = "watching"\n    return\n  }\n  report("lateError")', '    report("started")\n    step = "watching"\n    return\n  }\n  report("launchError")', "startFailureMeansNothingRan", "senpiReadsEndOfPipe"],
	['  report("launchError")\n  step = "gone"', '  report("exit")\n  step = "gone"', "exitMeansItRan", "senpiReadsReport"],
	["  if (!messageSent) pipeEnded = true\n  decide()", "  if (!messageSent) pipeEnded = true", "everySessionSettles", "senpiNoticesProcessGone"],
	['  if (!processGone || pipeEnded || outcome !== "none") return\n  pipeEnded = true\n  decide()', '  if (!processGone || pipeEnded || outcome !== "none") return\n  pipeEnded = true', "everySessionSettles", "readingTimeRunsOut"],
	['  else if (sawLateError) outcome = "mayHaveStarted"\n  else if (sawStarted)', "  else if (sawLateError) startDirectly()\n  else if (sawStarted)", "commandRunsAtMostOnce", "senpiReadsEndOfPipe"],
];

faults["windows-session-quit"] = [
	['  if (host === "gone") end()\n  else step = "watching"', '  step = "watching"', "quitLeavesNothingRunning", "everythingSettles"],
	['  opened = host === "gone" ? "stranger" : "host"', '  opened = "stranger"', "quitLeavesNothingRunning", "everythingSettles"],
	["  inJob = true\n", "", "nothingRunsUnowned", "supervisorStartsShell"],
	['  if (program === "running" && inJob) program = "ended"\n', "", "nothingRunsUnowned", "hostEndsSupervisor"],
	["  else exitReported = true", "  else {\n    exitReported = true\n    handleHeld = false\n  }", "leftoversStayReachable", "supervisorReportsExit"],
	['!exitReported || program === "running") return', "!exitReported) return", "leftoversKeepRunning", "supervisorFindsJobEmpty"],
];

faults["eval-turn-hold"] = [
	['detachAt = onTimeout === "error" ? 2 : 1', 'detachAt = onTimeout === "error" ? 9 : 1', "turnFreeByWindow", "tick"],
	['  if (slot === "free") detach()\n}', "}", "messageFreesTurn", "queueMessage"],
	['  if (now === killAt) {', '  if (now === killAt && turn === "held") {', "deadlineStillKills", "tick"],
	["  else notified++", "", "endsWithOneReport", "completes"],
];

faults["shell-conformance-case"] = [
	['  verdict = errors === 0 ? "passed" : first', '  verdict = errors === 0 ? "passed" : first === "case" && errors > 1 ? "directory" : first', "firstErrorIsReported", "report"],
	['  if (left) fail("directory")', "", "firstErrorIsReported", "report"],
	['    child = child === "running" ? "dead" : child\n', "", "failedCaseEndsItsTree", "report"],
	['  phase = "ending"', '  phase = "removing"', "failedCaseEndsItsTree", "report"],
];

faults["shell-resolve"].push(
	[
		'if ((bundled === "ok" || bundled === "corrupt") && cached === "none") {',
		'if (bundled === "ok" || bundled === "corrupt") {',
		"startProbedOnce",
		"attempt",
	],
	[
		'      refused = "yes"\n',
		'      refused = "yes"\n      cached = "blocked"\n',
		"allowedShellIsUsed",
		"command",
	],
	[
		'if (onPath === "wsl-empty" && withBundled && startUsable()) return "bundled"',
		'if (onPath === "wsl-empty" && withBundled && startUsable()) return "wsl-bash"',
		"emptyLauncherNeverHidesBundled",
		"resolve",
	],
	[
		'if ((onPath === "wsl" || onPath === "wsl-broken") && caller !== "kernel") return "wsl-bash"',
		'if ((onPath === "wsl" || onPath === "wsl-broken" || onPath === "wsl-empty") && caller !== "kernel") return "wsl-bash"',
		"emptyLauncherNeverRuns",
		"resolve",
	],
	[
		'return bundled === "ok" ? "bundled" : "none"',
		'return "none"',
		"brokenWslFailureNamesBundled",
		"resolve",
	],
	[
		'if (onPath === "wsl-empty" && withBundled && startUsable()) return "bundled"',
		'if ((onPath === "wsl" || onPath === "wsl-empty") && withBundled && startUsable()) return "bundled"',
		"workingSetupsUnchanged",
		"resolve",
	],
	[
		'if (pathMore === "real" || pathMore === "alias-real") return "real"',
		'if (false) return "real"',
		"laterBashBeatsLauncher",
		"resolve",
	],
	[
		'if (pathMore === "real" || pathMore === "alias-real") return "real"',
		'if (pathMore !== "none") return "real"',
		"aliasIsNotRealBash",
		"resolve",
	],
	['  if (now === "error") {\n    reports++', '  if (now === "error") {\n    attempts++\n    reports++', "unavailableShellRunsNothing", "attempt"],
	['    finished = "yes"\n    return', "    return", "unavailableShellReportedOnce", "attempt"],
);

faults["cut-run-continuation"] = [
	["  interrupted = true\n  compacting = true\n  phase = \"pausing\"", "  phase = \"pausing\"", "answerOrNotice", "reopen"],
	["if (!endedByPerson) interrupted = true", "", "answerOrNotice", "reopen"],
	["if (!endedByPerson) interrupted = true", "interrupted = true", "stoppedStaysStopped", "reopen"],
	[
		"  runActive = false\n  interrupted = false\n  compacting = false\n  resumeNotice = false\n",
		"  resumeNotice = false\n",
		"stoppedStaysStopped",
		"reopen",
	],
	["  resumeNotice = false\n  queued = false", "  queued = false", "stoppedStaysStopped", "reopen"],
	["  queued = false\n  asksAgain = false\n  if (signalled()) return", "  asksAgain = false\n  if (signalled()) return", "stoppedStaysStopped", "reopen"],
	["  resumeNotice = false\n  startRun()", "  startRun()", "answeredOnce", "reopen"],
	["  if (cut) notice = true", "  if (cut) notice = true\n  if (cut) compacting = false", "answerOrNotice", "reopen"],
	["else if (refused) endVisibly()", 'else if (refused) phase = "idle"', "answerOrNotice", "resumeSent"],
	[
		'if (phase !== "committed") return\n  if (endedByPerson) {',
		'if (phase !== "committed") return\n  if (false) {',
		"stoppedStaysStopped",
		"reopen",
	],
	[
		'if (phase !== "admitting") return\n  if (endedByPerson) {',
		'if (phase !== "admitting") return\n  if (false) {',
		"stoppedStaysStopped",
		"admitted",
	],
	["const cut = !answered && (", "const cut = (", "answeredOnce", "reopen"],
	['  asksAgain = false\n  tail = "input"\n  phase = "running"', '  asksAgain = false\n  progressed = true\n  tail = "input"\n  phase = "running"', "noLoopWithoutWork", "reopen"],
	[
		'if (phase !== "resumeHeld" || cuts === 3) return\n',
		'if (phase !== "resumeHeld" || cuts === 3) return\n  interrupted = false\n  compacting = false\n  resumeNotice = false\n',
		"answerOrNotice",
		"reopen",
	],
	['if (phase === "down" || !drainHold) return', 'if (phase === "down") return', "acknowledgedDrainContinues", "reopen"],
];

faults["host-ensure-registration"] = [
	[
		'  if (expectsReport && !reported && (supervisor === "starting" || supervisor === "running")) {\n    supervisor = "aborting"\n  }',
		'',
		"noUnregisteredOrphan",
		"ensureKilled",
	],
	['  stop = registered ? "proved" : "refused"', '  stop = "proved"', "stopOnlyWhenProved", "requestStop"],
	['  stop = "refused"\n}', '  stop = "refused"\n  signaledReused = true\n}', "neverSignalReused", "refuseReusedStop"],
	[
		'  if (supervisor !== "aborting") return\n  host = "ended"\n  supervisor = "ended"',
		'  if (supervisor !== "aborting") return\n  supervisor = "ended"',
		"noHostAfterSupervisorEnded",
		"supervisorAborts",
	],
	['  reported = false\n  expectsReport = true\n  stop = "none"\n}', '  expectsReport = true\n  stop = "none"\n}', "normalEnsureLeavesHost", "ensureEnds"],
];

faults["host-handover-parked-reopen"] = [
	[
		'if (ownFamily()) return\n  park = "dropped"',
		'if (holder === "family") return\n  park = "dropped"',
		"familyIsNeverStandalone",
		"successorProbes",
	],
];

faults["resume-host-takeback"] = [
	[
		'if (phase !== "waiting" || hostHolder) return',
		'if (phase !== "waiting") return',
		"holderGoneBeforeSwitch",
		"tSwitch",
	],
	[
		'  hostOwns = false\n  phase = "waiting"',
		'  phase = "waiting"',
		"neverTwoWriters",
		"tSwitch",
	],
	[
		'  admission = "closed"\n  if (turn === "running")',
		'  if (turn === "running")',
		"acceptedMessageOnce",
		"cSend",
	],
	[
		'  if (message === "queued") message = "handed"\n',
		'',
		"noHandedTextLeftOnResume",
		"tSwitch",
	],
	[
		'  if (message === "handed") {\n    message = "restored"\n    givenBack++\n  }',
		'  if (message === "handed") {\n  }',
		"noHandedTextLeftOnResume",
		"tSwitch",
	],
	[
		'  if (message === "handed") {\n    message = "restored"\n    givenBack++\n  }',
		'  if (message === "handed") {\n    message = "restored"\n    givenBack += 2\n  }',
		"acceptedMessageOnce",
		"tSwitch",
	],
	[
		'export function tCancel() {\n  if (phase !== "choosing") return\n  phase = "cancelled"\n  claim = "none"\n}',
		'export function tCancel() {\n  if (phase !== "choosing") return\n  phase = "cancelled"\n}',
		"claimOwnedOrReleased",
		"tCancel",
	],
	[
		'  if (host !== "alive" || !hostOwns || !hostHolder) {\n    phase = "refused"\n    claim = "none"\n    return\n  }',
		'  if (host !== "alive" || !hostOwns || !hostHolder) {\n    phase = "refused"\n    return\n  }',
		"claimOwnedOrReleased",
		"tProbe",
	],
	[
		'  hostOwns = false\n  phase = "waiting"',
		'  hostOwns = false\n  otherAlive = false\n  phase = "waiting"',
		"otherSessionsSurvive",
		"hostRelease",
	],
	[
		'  hostOwns = false\n  phase = "waiting"',
		'  hostOwns = false\n  hostSignalled = true\n  phase = "waiting"',
		"neverSignalsHost",
		"hostRelease",
	],
	[
		'  if (message === "handed") message = "returned"\n  phase = "refused"\n  claim = "none"',
		'  if (message === "handed") message = "returned"\n  tLocal = true\n  phase = "resumed"',
		"neverTwoWriters",
		"tTimeout",
	],
	[
		'  if (claim !== "none") {\n    t2 = "refused"\n    return\n  }',
		'  if (false) {\n    t2 = "refused"\n    return\n  }',
		"claimOwnedOrReleased",
		"t2Attempt",
	],
];

const { models } = JSON.parse(readFileSync("specs/tla/manifest.json", "utf8"));
assert.ok(models.length > 0, "No models registered");
faults["turn-start-open-circuit"] = [
	["if (probeActive) {", "if (false) {", "probeTurnHasSingleAttempt", "primaryFails"],
	[
		'if (phase !== "request" || model !== "primary" || primaryHealthy) return',
		'if (phase !== "request" || model !== "primary") return',
		"recoveredPrimaryStays",
		"fallbackSwitches",
	],
	[
		'if (phase !== "request" || model !== "fallback") return\n\tanswers++',
		'if (phase !== "request" || model !== "fallback") return\n\tanswers += 2',
		"noDuplicateTurn",
		"fallbackAnswers",
	],
];

faults["goal-quiet-wait"] = [
	['if (answers === "check") grow();', "", "quietWaitIsCheap", "checkDue"],
	['if (answers === "none") sameReplies++;', "sameReplies++;", "waitNeverBlocks", "endWithSameReply"],
	["const lookSpendsTheCap = false;", "const lookSpendsTheCap = true;", "waitNeverBlocks", "checkDue"],
	["armed = false;\n  afterWork = true;", "afterWork = true;", "workIsCheckedEarly", "endWithWork"],
	["  armed = true;", "", "neverStallsUnnoticed", "endWithWork"],
	[
		'  wait = "early";\n  armed = false;',
		'  wait = answers === "check" ? "first" : "early";\n  armed = false;',
		"workIsCheckedEarly",
		"endWithWork",
	],
	['armedWait = watched ? wait : "early";', "armedWait = wait;", "unwatchedIsLookedAtEarly", "endWithPoll"],
	['if (armed) armedWait = "early";', "", "unwatchedIsLookedAtEarly", "unwatchedJoins"],
	["  untold = true;\n  lookArmed = true;\n}\n\n// #watch", "  untold = true;\n}\n\n// #watch", "deadChannelIsTold", "oneChannelStalls"],
	["const newlyStalled = 0;", "const newlyStalled = stalled;", "deadChannelIsTold", "oneChannelVanishes"],
	["const dropsTheLook = false;", "const dropsTheLook = true;", "deadChannelIsTold", "unwatchedJoins"],
	["const restoresAStoppedGoal = false;", "const restoresAStoppedGoal = true;", "stoppedStaysStopped", "restart"],
	["  lookArmed = untold;", "", "deadChannelIsTold", "sourcesReport"],
	["const countsAsEnded = false;", "const countsAsEnded = true;", "restartCostsNoTurn", "restart"],
	["armedWait = before;", 'armedWait = "early";', "restartKeepsTheStep", "restart"],
];

faults["same-model-wait-budget"] = [
	[
		"const canRetry = retries < MAX_RETRIES && (rungsLeft === 0 || attemptMs < WAIT_BUDGET_MS)",
		"const canRetry = retries < MAX_RETRIES",
		"boundedWaitBeforeFallback",
		"attemptStalls",
	],
	[
		"const canRetry = retries < MAX_RETRIES && (rungsLeft === 0 || attemptMs < WAIT_BUDGET_MS)",
		"const canRetry = rungsLeft === 0 || attemptMs < WAIT_BUDGET_MS",
		"noEndlessRetry",
		"attemptFailsFast",
	],
	[
		"const canRetry = retries < MAX_RETRIES && (rungsLeft === 0 || attemptMs < WAIT_BUDGET_MS)",
		"const canRetry = retries < MAX_RETRIES && attemptMs < WAIT_BUDGET_MS",
		"noEarlyEnd",
		"attemptStalls",
	],
	[
		"\tattemptMs = 0\n\trungElapsedMs = 0",
		"\trungElapsedMs = 0",
		"freshBudgetPerRung",
		"attemptFailsFast",
	],
	[
		"\trungsLeft = 0\n\tif (retries < MAX_RETRIES) {",
		"\trungsLeft = 0\n\tif (false) {",
		"noEarlyEnd",
		"switchRefused",
	],
	[
		'\tanswers++\n\tphase = "done"',
		'\tanswers += 2\n\tphase = "done"',
		"noDuplicateTurn",
		"attemptAnswers",
	],
];
faults["compaction-designated-chain"] = [
	["const outsideAllowed = () => !sessionPolicy", "const outsideAllowed = () => true", "designatedNeverUsesOutside", "resolve"],
	["const outsideAllowed = () => !sessionPolicy", "const outsideAllowed = () => false", "unpinnedKeepsOutsideModel", "resolve"],
	[
		"else if (!outsideAllowed() && chainUsable) {",
		"else if (!outsideAllowed() && chainUsable && false) {",
		"designatedUsesUsableChainRung",
		"resolve",
	],
	[
		"else if (!outsideAllowed() && chainUsable) {",
		"else if (!outsideAllowed() && true) {",
		"designatedFailsTypedWithoutChain",
		"resolve",
	],
];
faults["longsession-memory-and-rpc-liveness"] = [
	["\tmcpInFlight--\n\tcallerListeners--", "\tmcpInFlight--", "mcpListenersMatchInFlight", "finishMcpCall"],
	["\tgetStateInFlight--", "\tgetStateInFlight--\n\trehydratedByRead = true\n\tresidentBlobs = 2", "readOnlyProbeNeverRehydrates", "finishGetState"],
	["\tclosingSessions--\n\tregistrySize--", "\tclosingSessions--", "noClosedSessionRetained", "finishCloseSession"],
	["\tneedsCompaction = false\n\tcompactionFailed = false\n\tphase = \"idle\"\n\tisCompacting = false\n\tapplyDeferredSetModel()", "\tneedsCompaction = false\n\tcompactionFailed = false\n\tphase = \"idle\"\n\tapplyDeferredSetModel()\n\tisCompacting = false", "deferredSetModelAppliesWhenIdle", "compactionSucceed"],
	["\tcompactionFailed = true\n\tphase = \"idle\"\n\tisCompacting = false\n\tapplyDeferredSetModel()\n\treleaseSettledSessionMemory(false)", "\tcompactionFailed = true\n\tphase = \"idle\"\n\tisCompacting = false\n\tapplyDeferredSetModel()", "failedCompactionReleasesMemory", "compactionFailTerminal"],
	["\tif (aggressive) residentBlobs = 0", "\tif (aggressive) residentBlobs = 1", "aggressivePressureSpillsToZero", "hostMemoryPressure"],
	["\tif (model === \"primary\" && primary503 && !fallbackTried) return", "\tif (false) return", "noCompaction503Wedge", "compactionFailTerminal"],
	["\tif (isCompacting) {\n\t\tsetModel = \"deferred\"\n\t\treturn\n\t}", "\tif (isCompacting) {\n\t\tsetModel = \"refused_busy\"\n\t\treturn\n\t}", "setModelNeverRefusedBusyDuringCompaction", "rpcSetModelRequest"],
	["\tif (mcpInFlight > 0) mcpCancelled = true", "\tif (false) mcpCancelled = true", "callerAbortForwardsToInFlightCall", "abortCallerSignal"],
	["\telse if (residentBlobs > 1) residentBlobs = 1", "", "idleReleaseCapsResident", "idleSettleRelease"],
	["\truntimeTokenized = true", "", "runtimeMessagesTokenizedAfterRelease", "idleSettleRelease"],
];

// parksOnlyWhenIdle follows from noInFlightLeak, which is reported first, so the park fault names that one.
// Each of these breaks one more rule that no fault above reaches.
faults["shell-resolve"].push(
	[
		'return installed(caller !== "config")',
		'return installed(caller !== "config" || pathMatch() === "wsl-empty")',
		"configNeverMovesOnItsOwn",
		"resolve",
	],
	[
		'"system"\n  if (mode === "bundled") return',
		'mode === "bundled" && bundled === "ok" ? "bundled" : "system"\n  if (mode === "bundled") return',
		"bundledOnlyOnWindows",
		"resolve",
	],
	[
		"function next() {\n  const path = explicit()\n",
		'function next() {\n  const path = mode === "bundled" && platform === "win32" ? "unset" : explicit()\n',
		"explicitPathKeepsItsMeaning",
		"resolve",
	],
	[
		'if (mode === "bundled") return bundled === "ok" ? "bundled" : "error"',
		'if (mode === "bundled" && bundled === "ok") return "bundled"',
		"explicitModeIsHonest",
		"resolve",
	],
	['  if (withBundled && startUsable()) return "bundled"\n', "", "errorOnlyWithoutAnyShell", "resolve"],
	['  if (withBundled && mode === "auto" && startUsable()) return "bundled"\n', "", "bundledRunsWithoutARealBash", "resolve"],
	[
		'  const onPath = pathMatch()\n  if (gitBash',
		'  if (withBundled && mode === "auto" && startUsable()) return "bundled"\n  const onPath = pathMatch()\n  if (gitBash',
		"realBashRunsFirst",
		"resolve",
	],
	[
		'if (withBundled && mode === "auto" && startUsable()) return "bundled"',
		'if (withBundled && mode === "auto") return startUsable() ? "bundled" : nothing()',
		"installedIsTheWayOut",
		"resolve",
	],
);

faults["codemode-idle-park-closed"] = [
	['  waiting = "none"\n  inFlight--\n', '  waiting = "none"\n', "noInFlightLeak", "runRejects"],
	['  waiting = "cancelled"\n  inFlight--\n', '  waiting = "cancelled"\n', "noInFlightLeak", "cancelWaiting"],
	['  waiting = "cancelled"\n  inFlight--\n  phase = "ready"', '  inFlight--\n  phase = "ready"', "waitingCellSettles", "cancelWaiting"],
	['if (phase !== "ready" || inFlight !== 0) return', 'if (phase === "parked") return', "parksOnlyWhenIdle", "park"],
];
faults["terminal-host-restart"] = [
	['  if (lease === "old" && oldHost === "running") return\n', "", "oneHostRunsTheWatches", "respawnWatch"],
	['  if (reading === "unclear" || watchPid === "stranger") {', '  if (reading === "unclear") {', "noStrangerIsKilled", "endOldWatch"],
	['    told = "unverified"', '    told = "clean"', "aSecondCopyIsSaid", "respawnWatch"],
	['  restores++\n  newHost = "owner"', '  restores++', "restoredOnce", "respawnWatch"],
	['  if (newHost !== "waiting") lease = "free"', '  if (newHost === "owner") lease = "free"', "leaseHasALiveOwner", "newHostQuits"],
];

faults["written-files-index"] = [
	[
		'  copyMtime = "source"',
		'  copyMtime = "now"',
		"editedFileNeverReportedClean",
		"scan",
	],
	[
		'  lastReport = "unchecked"\n  if (refreshing) return\n  strikes++',
		'  lastReport = "unchecked"\n  strikes++',
		"noStrikeWhileRefreshing",
		"budgetEnds",
	],
	[
		'  session = "closed"\n  refreshing = false',
		'  session = "closed"',
		"noRefreshOutlivesSession",
		"closeSession",
	],
	[
		'  if (lock === "stale") lock = "none"',
		'  if (false) lock = "none"',
		"refreshedCopyIsSaved",
		"refreshCompletes",
	],
];

faults["terminal-output-end"] = [
	['if (!drained || program', 'if (shell !== "ended" || program', "shellTextIsNeverLost", "report"],
	['shell !== "ended" || shellText === "waiting" || drained', 'shell !== "ended" || drained', "shellTextIsNeverLost", "report"],
	['  if (!outputEnded && !waitOver) return\n', "", "shellTextIsNeverLost", "report"],
	["  open = false\n  exit", "  exit", "nothingArrivesAfterTheExit", "deliver"],
	['  exit = "reported"\n}\n\n// Keeps', '  exit = "reported"\n  if (program === "holding") program = "ended"\n}\n\n// Keeps', "theOtherProgramKeepsRunning", "report"],
];

faults["openai-ws-cache"] = [
	["  if (!busy) {\n    open = false;", "  if (true) {\n    open = false;", "leasedSocketStaysOpen", "codexHintMismatch"],
	["  if (busy) return;\n  open = false;", "  open = false;", "leasedSocketStaysOpen", "expireFirst"],
	["  busy = false;\n  open = false;\n  if (cache === 1) cache = 0;", "  busy = false;\n  open = false;\n  cache = 0;", "replacementKeepsItsSlot", "releaseFirst"],
	["  if (busy) return;\n  open = false;\n  if (cache === 1) cache = 0;", "  if (busy) return;\n  open = false;\n  cache = 0;", "replacementKeepsItsSlot", "expireFirst"],
];

faults["response-end"] = [
	['  if (current() !== "first") return\n', "", "onlyTheJudgedResponseIsCut", "judge"],
	["  if (callOpen) return\n", "", "noTruncatedCallRuns", "cutSettles"],
	['  if (personStopped) {\n    first = "aborted"', '  if (false) {\n    first = "aborted"', "noReplyCompletesAfterTheStop", "cutSettles"],
	["    deliveries++\n", "    deliveries += 2\n", "inputRunsOnce", "next"],
	["  first = \"completed\"\n}\n\nexport function providerFinishes", "  first = \"completed\"\n  run = \"over\"\n}\n\nexport function providerFinishes", "inputRunsOnce", "cutSettles"],
];

faults["tui-control-retirement"] = [
	['if (owner === "next" && phase.first !== "closed") return', "", "oneSubscriber", "begin"],
	['if (active === owner) active = "none"', 'if (active === owner && !failed) active = "none"', "failureCannotPin", "settled"],
	['  release(owner)\n  phase[owner] = "closing"', '  phase[owner] = "closing"', "firstReleased", "settled"],
	["  if (failed) {\n    release(owner)", '  if (failed) {\n    if (owner === "first") release(owner)', "nextReleased", "opened"],
	["if (retired[owner]) close(owner)", "if (false) close(owner)", "noRetiredOwner", "handoff"],
	['  if (phase[owner] === "owned") close(owner)\n}\n\nexport function begin', "}\n\nexport function begin", "noRetiredOwner", "retire"],
	['  active = owner\n  phase[owner] = "returning"', '  phase[owner] = "returning"', "liveSuccessor", "handoff"],
	["  if (retired[owner] || !subscribed[owner]) return", "  if (!subscribed[owner]) return", "noStaleDrain", "drain"],
	["  if (retired[owner] || !subscribed[owner]) return", "  if (retired[owner]) return", "noStaleDrain", "drain"],
];

faults["pty-registry-lifecycle"] = [
	["  if (overflow <= 0) {", "  if (overflow <= 1) {", "capacityNeverExceeded", "finishCreate"],
	["if (live + checking + evictingForCreate + ready >= maxSessions) {", "if (live + checking + ready >= maxSessions) {", "liveNeverOvercommitted", "startCreate"],
	["  if (evictingForCreate === 0) return\n  evictingForCreate--\n  checking++", "  evictingForCreate--\n  checking++", "reservationIsReleased", "finishCreateEviction"],
	["  } else if (evicting === 0) {", "  } else {", "admittedCreateIsNeverRefused", "checkCreate"],
	["  detachedFailure = true\n  stoppedFirst = true", "  detachedFailure = true", "detachedFailureStillStopsShell", "stopFirst"],
	["  if (!detachedCleanedFirst || removedFirst) return", "  if ((!detachedCleanedFirst && !stopFailureFirst) || removedFirst) return", "noRemoveBeforeDetachedCleanup", "removeFirst"],
	["  if (!teardown || !removedFirst || !removedSecond) return", "  if (!teardown || !killedSecond || (!killedFirst && !stopFailureFirst)) return", "stopFailureStillCleansDetached", "finishTeardown"],
	["  if ((!killedFirst && !stopFailureFirst) || detachedCleanedFirst) return", "  if (!teardown || detachedCleanedFirst) return", "completedTeardownKilledOrFailedStop", "finishTeardown"],
	["  if (!teardown || !removedFirst || !removedSecond) return", "  if (!teardown || !detachedCleanedFirst || !killedSecond) return", "completedTeardownRemovedEveryEntry", "finishTeardown"],
];

async function check(tla, source, fileName, checkDeadlock) {
	const compiled = await tla.compile({ source, fileName });
	const options = { ...compiled, workers: 1 };
	if (checkDeadlock === true) {
		options.config = { ...tla.parseConfig(compiled.config), checkDeadlock: true };
	}
	return tla.check(options);
}

async function checkModel({ id, spec, checkDeadlock }) {
	const modulePath = process.env.TLA_PACKAGE_PATH ?? "tla";
	const tla = await import(isAbsolute(modulePath) ? pathToFileURL(modulePath).href : modulePath);
	const source = readFileSync(spec, "utf8");
	const baseline = await check(tla, source, spec, checkDeadlock);
	assert.equal(baseline.status, "success", `${id}: baseline failed: ${baseline.failure?.message ?? baseline.status}`);
	const lines = [];
	for (const [before, after, property, action] of faults[id]) {
		const label = `${id}: ${before} -> ${after}`;
		const parts = source.split(before);
		assert.equal(parts.length, 2, `${label}: expected exactly one mutation target`);
		const result = await check(tla, parts.join(after), spec, checkDeadlock);
		assert.equal(result.status, "invariant-violation", `${label}: expected ${property}, got ${result.status}`);
		const { name, trace } = result.violation;
		assert.equal(name, property, `${label}: unexpected invariant`);
		const actions = trace.slice(1).map((step) => step.action);
		assert.equal(actions.at(-1), action, `${label}: unexpected counterexample`);
		lines.push(`${label}: ${name} via ${actions.join(" -> ")}`);
	}
	return lines;
}

function checkInWorker(model) {
	return new Promise((resolve, reject) => {
		const worker = new Worker(fileURLToPath(import.meta.url), { workerData: model });
		worker.once("message", resolve);
		worker.once("error", reject);
		// A no-op once the promise settled; otherwise the worker ended without an answer.
		worker.once("exit", (code) => reject(new Error(`${model.id}: the checker exited with code ${code}`)));
	});
}

if (isMainThread) {
	assert.deepEqual(
		models.map(({ id }) => id).sort(),
		Object.keys(faults).sort(),
		"Expected controls for every registered model and no extras",
	);
	for (const { id } of models) assert.ok(faults[id].length > 0, `${id}: no mutations`);

	// One model per worker: models share nothing, and a failing one must not hide the others.
	const startedAt = Date.now();
	const waiting = [...models];
	let caught = 0;
	const checkNext = async () => {
		for (let model = waiting.shift(); model; model = waiting.shift()) {
			try {
				const lines = await checkInWorker(model);
				caught += lines.length;
				console.log(lines.join("\n"));
			} catch (error) {
				process.exitCode = 1;
				console.error(error);
			}
		}
	};
	const workers = Math.min(availableParallelism(), models.length);
	await Promise.all(Array.from({ length: workers }, checkNext));
	console.log(
		`${caught} faults caught in ${models.length} models, ${workers} at a time, in ${Math.round((Date.now() - startedAt) / 1000)} s`,
	);
} else {
	parentPort.postMessage(await checkModel(workerData));
}
