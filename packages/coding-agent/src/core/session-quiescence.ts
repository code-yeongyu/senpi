import type { EngineTurnCap } from "./engine-turn-limit.ts";
import type { BlockedByHistory } from "./policy-refusal-streak.ts";
import type { HoldKind } from "./engine-turn-hold.ts";
import type { HumanWait, SessionLifecycle } from "./session-lifecycle-types.ts";

export type QuiescenceBlocker =
	| Exclude<HoldKind, "unattended">
	| Exclude<HumanWait["kind"], "stalled">
	| "restoring"
	| "running"
	| "compacting"
	| "bash"
	| "session_work"
	| "retry"
	| "input_admission"
	| "pending_messages"
	| "children"
	| "background"
	| "run_paused"
	| "dialog"
	| "human_wait"
	| "held"
	| "engine_turn_cap";

/** An observation at one lifecycle revision. Admission can change independently of that revision. */
export interface SessionQuiescence {
	readonly version: 1;
	readonly seq: number;
	readonly epoch: number;
	readonly humanInputRevision: number;
	readonly quiet: boolean;
	readonly reason: "idle" | "ended" | "unattended" | "stalled" | "blocked";
	readonly blockers: readonly QuiescenceBlocker[];
	readonly retryAtMs?: number;
}

interface QuiescenceFacts {
	readonly lifecycle: SessionLifecycle;
	readonly holds: readonly { readonly kind: HoldKind }[];
	readonly activity?: { readonly busy: boolean };
	readonly isStreaming: boolean;
	readonly isCompacting: boolean;
	readonly isBashRunning: boolean;
	readonly runPaused?: boolean;
	readonly pendingMessageCount: number;
	readonly pausedHeldInputCount?: number;
	readonly pendingQuestions?: readonly unknown[];
	readonly pendingDialogs?: readonly unknown[];
	readonly retryWait?: { readonly until: string };
	readonly engineTurnCap?: EngineTurnCap;
	readonly blockedByHistory?: BlockedByHistory;
}

/** Lifecycle precedence can hide work beneath a hold or a human wait. Inspect the underlying facts too. */
export function sessionQuiescence(
	state: QuiescenceFacts,
	live: { inputAdmissionPending: boolean; pendingDelivery: boolean; retrying: boolean },
): SessionQuiescence {
	const { lifecycle } = state;
	const { seq, epoch, humanInputRevision, waitingOn: waits } = lifecycle;
	const blockers = new Set<QuiescenceBlocker>();
	if (lifecycle.restoring) blockers.add("restoring");
	if (state.isStreaming || lifecycle.activity) blockers.add("running");
	if (state.isCompacting) blockers.add("compacting");
	if (state.isBashRunning) blockers.add("bash");
	if (live.inputAdmissionPending) blockers.add("input_admission");
	if (state.pendingMessageCount || state.pausedHeldInputCount || live.pendingDelivery)
		blockers.add("pending_messages");
	if (state.activity?.busy) blockers.add("session_work");
	if (lifecycle.runPaused || state.runPaused) blockers.add("run_paused");
	if (state.engineTurnCap) blockers.add("engine_turn_cap");
	if (state.blockedByHistory) blockers.add("blocked_by_history");
	if (state.pendingQuestions?.length) blockers.add("question");
	if (state.pendingDialogs?.length) blockers.add("dialog");
	if (waits?.children) blockers.add("children");
	if (waits?.background.length || waits?.backgroundOmitted) blockers.add("background");

	// Only a retry that will start by itself. A failure names its time when nothing is armed (senpi#10273): it is a record.
	let retryAtMs: number | undefined;
	function retryAt(value: number | undefined): void {
		if (value !== undefined && Number.isFinite(value)) retryAtMs = Math.min(value, retryAtMs ?? Infinity);
	}
	if (state.retryWait) retryAt(Date.parse(state.retryWait.until));
	for (const source of waits?.background ?? []) retryAt(source.retryAtMs);
	if (retryAtMs !== undefined || state.retryWait || live.retrying) blockers.add("retry");

	let unattended = false;
	for (const hold of [...(lifecycle.holds ?? []), ...state.holds]) {
		if (hold.kind === "unattended") unattended = true;
		else blockers.add(hold.kind);
	}
	let stalled = false;
	for (const wait of waits?.human ?? []) {
		if (wait.kind === "stalled") stalled = true;
		else blockers.add(wait.kind);
	}
	switch (lifecycle.state) {
		case "running":
			blockers.add("running");
			break;
		case "waiting_children":
			blockers.add("children");
			break;
		case "waiting_background":
			blockers.add("background");
			break;
		case "waiting_human":
			if (!waits?.human.length) blockers.add("human_wait");
			break;
		case "held":
			if (!lifecycle.holds?.length && !state.holds.length) blockers.add("held");
			break;
		case "paused":
			blockers.add("run_paused");
			break;
		case "done":
		case "failed":
		case "cancelled":
			break;
		default:
			lifecycle.state satisfies never;
			blockers.add("session_work");
	}

	const quiet = blockers.size === 0;
	return {
		version: 1,
		seq,
		epoch,
		humanInputRevision,
		quiet,
		reason: !quiet ? "blocked" : unattended ? "unattended" : stalled ? "stalled" : epoch === 0 ? "idle" : "ended",
		blockers: [...blockers],
		...(retryAtMs === undefined ? {} : { retryAtMs }),
	};
}
