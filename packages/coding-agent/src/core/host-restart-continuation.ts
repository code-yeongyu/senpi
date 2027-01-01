/**
 * What a host restart released on a session that was live when the previous host ended (senpi#7020). The restart
 * owns two holds and nothing else: the superseded host's drain hold (`HOST_DRAIN_HOLD_KEY`), and the interrupted-run
 * hold over a run the restart cut short, when the engine started that run. A run a person started waits for that
 * person, unless the host's own planned generation change cut it: a session the superseded generation's drain held
 * (`HOST_DRAIN_HOLD_KEY`) continues its cut run whoever started it (senpi#8500). A continuation of a cut run is
 * continued again when it made progress before the next cut, up to `RESTART_CONTINUATION_LIMIT` continuations without
 * new input, so a crash loop stops (senpi#7079).
 */
import { ENGINE_TURN_START_ENTRY_TYPE, resetsEngineTurnHistory } from "./engine-turn-limit.ts";
import { REDUCTION_RESUME_TYPE } from "./extensions/builtin/compaction/context-reduction-handoff.ts";
import { TTSR_INJECTION_CUSTOM_TYPE } from "./extensions/builtin/ttsr/types.ts";
import type { SessionHold } from "./engine-turn-hold.ts";
import { SESSION_CONTROL_DELIVERY_TYPE, sessionControlSenderOf } from "./extensions/session-control-types.ts";
import type { SessionEntry } from "./session-manager.ts";
import { STOP_RESUME_CUSTOM_TYPE } from "./stop-resume-directive.ts";

/** The hold a superseded host's drain puts on a session nobody is attached to (senpi#3114). */
export const HOST_DRAIN_HOLD_KEY = "host-drain";
const INTERRUPTED_RUN_HOLD_KEY = "interrupted-run";

/** Productive continuations without a person's input or a peer delivery in between (senpi#7079, #8959). */
const RESTART_CONTINUATION_LIMIT = 3;

/**
 * Why a restart left an engine-started run held: its last model response had already failed on its own (a provider
 * 429, senpi#7449), or it keeps being cut with no progress, or it reached the limit.
 */
export type RestartHoldReason = "ended_on_provider_error" | "repeated_restart_no_progress" | "repeated_restart_limit";

type RestartVerdict = { readonly continue: true } | { readonly continue: false; readonly reason?: RestartHoldReason };

function isRestartContinuation(entry: SessionEntry): boolean {
	return (
		entry.type === "custom_message" &&
		entry.customType === STOP_RESUME_CUSTOM_TYPE &&
		(entry.details as { resumeCause?: unknown } | undefined)?.resumeCause === "interrupted"
	);
}

/** The messages that start a stopped run again: a person who ends the run while one is on its way takes it back. */
export const CONTINUATION_TYPES: ReadonlySet<string> = new Set([REDUCTION_RESUME_TYPE, STOP_RESUME_CUSTOM_TYPE]);

/** Engine turns that go on with the run they interrupted, whoever started that: no new origin, no new budget. */
const SAME_RUN_TURNS: ReadonlySet<unknown> = new Set([REDUCTION_RESUME_TYPE, TTSR_INJECTION_CUSTOM_TYPE]);

export function startsEngineRun(entry: SessionEntry): boolean {
	if (entry.type !== "custom" || entry.customType !== ENGINE_TURN_START_ENTRY_TYPE) return false;
	return !SAME_RUN_TURNS.has((entry.data as { customType?: unknown } | undefined)?.customType);
}

/** A completed model response or a recorded tool result; a result the restore wrote for a cut tool is not progress. */
function isProgress(entry: SessionEntry): boolean {
	if (entry.type !== "message") return false;
	const message = entry.message;
	if (message.role === "assistant")
		return message.stopReason === "stop" || message.stopReason === "length" || message.stopReason === "toolUse";
	if (message.role !== "toolResult") return false;
	return (message.details as { interrupted?: unknown } | undefined)?.interrupted === undefined;
}

/** A person starts a new run. A peer resets the same budget but leaves the engine as the run's origin (senpi#7768). */
export function newInput(entry: SessionEntry): "person" | "peer" | undefined {
	if (entry.type === "message" && entry.message.role === "user") return "person";
	if (entry.type !== "custom_message") return undefined;
	if (resetsEngineTurnHistory(entry.customType, entry.details)) return "person";
	if (entry.customType !== SESSION_CONTROL_DELIVERY_TYPE) return undefined;
	const sender = sessionControlSenderOf(entry.details);
	return sender?.kind === "command_line" || sender?.kind === "external" ? "person" : "peer";
}

/**
 * Whether the run the restart cut continues. Continuations of a cut run are walked past to the run's own start: a run
 * the engine started continues, a run a person started continues only when `planned` (the host's own generation change
 * cut it, senpi#8500). A run whose newest model response ended in an error was not cut by the restart: it had already
 * stopped, so continuing it only repeats that request (senpi#7449). A context that did not fit is not that: the engine
 * compacts first, so the next request is a different one (`overflowed`; `branch` carries no error text to tell it by).
 */
function restartVerdict(branch: readonly SessionEntry[], planned: boolean, overflowed: boolean): RestartVerdict {
	let origin: "person" | "engine" | undefined;
	let lastResponse: string | undefined;
	let latestProgress: boolean | undefined;
	let progressed = false;
	let sinceInput = 0;
	let sawInput = false;
	for (let index = branch.length - 1; index >= 0; index--) {
		const entry = branch[index];
		if (entry === undefined) continue;
		const input = newInput(entry);
		if (input !== undefined) {
			sawInput = true;
			if (input === "person") origin ??= "person";
		} else if (isRestartContinuation(entry)) {
			// A directive has no engine-turn marker. Count it once for work before the next directive
			// or independent engine turn, even when other attempts died during admission (senpi#8959).
			latestProgress ??= progressed;
			if (!sawInput && progressed) sinceInput++;
			progressed = false;
		} else if (startsEngineRun(entry)) {
			origin = "engine";
			progressed = false;
		} else if (entry.type === "message") {
			if (origin === undefined && lastResponse === undefined && entry.message.role === "assistant")
				lastResponse = entry.message.stopReason;
			progressed ||= isProgress(entry);
		}
		// Only the budget can require looking behind the run's own start.
		if (origin !== undefined && (!latestProgress || sawInput || sinceInput >= RESTART_CONTINUATION_LIMIT)) break;
	}
	if (origin === undefined) return { continue: false };
	if (lastResponse === "error" && !overflowed) return { continue: false, reason: "ended_on_provider_error" };
	if (origin === "person" && !planned) return { continue: false };
	if (latestProgress === false) return { continue: false, reason: "repeated_restart_no_progress" };
	return sinceInput >= RESTART_CONTINUATION_LIMIT
		? { continue: false, reason: "repeated_restart_limit" }
		: { continue: true };
}

/** The data the interrupted-run hold carries on a session the restart left held for a repeated restart. */
export function restartHoldData(
	continued: boolean,
	branch: () => readonly SessionEntry[],
	planned: boolean,
	overflowed = false,
): { readonly reason: RestartHoldReason } | undefined {
	if (!continued) return undefined;
	const verdict = restartVerdict(branch(), planned, overflowed);
	return verdict.continue || verdict.reason === undefined ? undefined : { reason: verdict.reason };
}

/**
 * `resume`: the restart's holds are the only ones, so the session resumes through the ordinary Resume path. `release`:
 * another hold stays (a person's Stop, an unattended hold the session already had), so only the drain hold is dropped.
 */
export function restartRelease(
	holds: readonly SessionHold[],
	branch: () => readonly SessionEntry[],
	overflowed = false,
): { readonly resume: true; readonly interruptedRun: boolean } | { readonly release: readonly string[] } | undefined {
	const restartKeys = new Set([HOST_DRAIN_HOLD_KEY]);
	const planned = holds.some((hold) => hold.key === HOST_DRAIN_HOLD_KEY);
	if (
		holds.some((hold) => hold.key === INTERRUPTED_RUN_HOLD_KEY) &&
		restartVerdict(branch(), planned, overflowed).continue
	)
		restartKeys.add(INTERRUPTED_RUN_HOLD_KEY);
	const restartHolds = holds.filter((hold) => restartKeys.has(hold.key));
	if (restartHolds.length === 0) return undefined;
	if (restartHolds.length === holds.length)
		return { resume: true, interruptedRun: restartKeys.has(INTERRUPTED_RUN_HOLD_KEY) };
	return holds.some((hold) => hold.key === HOST_DRAIN_HOLD_KEY) ? { release: [HOST_DRAIN_HOLD_KEY] } : undefined;
}
