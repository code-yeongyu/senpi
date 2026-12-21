// RPC wake admission (#9274): a monitor/engine triggerTurn wake owns the
// asynchronous admission gap, a plain prompt is acknowledged as queued in that
// gap, and the prompt is dispatched exactly once after the wake settles.
//
// This is intentionally a small user-visible boundary model: the requester
// observes the queued frame, then observes one provider-visible prompt turn.
type Phase = "idle" | "wake-admitting" | "wake-running" | "done";

let phase: Phase = "idle";
let wakeClaim = false;
let plainSubmitted = false;
let plainQueued = false;
let queuedAck = false;
let stdioAckDelivered = false;
let wakeDispatches = 0;
let promptDispatches = 0;

export function startWake() {
	if (phase !== "idle") return;
	phase = "wake-admitting";
	wakeClaim = true;
}

export function plainPrompt() {
	if (phase !== "wake-admitting" || plainSubmitted) return;
	plainSubmitted = true;
	// The admission claim is the observable distinction between a real wake
	// preflight and an already-running turn. A prompt joining that claim is
	// immediately queued rather than waiting for wake completion.
	if (wakeClaim) {
		plainQueued = true;
		queuedAck = true;
	}
}

export function deliverStdioQueuedFrame() {
	if (!queuedAck || stdioAckDelivered) return;
	stdioAckDelivered = true;
}

export function admitWake() {
	if (phase !== "wake-admitting") return;
	phase = "wake-running";
	wakeDispatches++;
}

export function finishWake() {
	if (phase !== "wake-running") return;
	if (plainQueued && !stdioAckDelivered) return;
	phase = "done";
	wakeClaim = false;
	if (plainQueued) {
		promptDispatches++;
		plainQueued = false;
	}
}

// A prompt accepted during the admission gap must be acknowledged before the
// wake can finish. This catches the old wait-for-session-work behaviour.
export const queuedAckIsImmediate = () =>
	!plainSubmitted || phase !== "wake-admitting" || queuedAck;

// Stdio has no socket connection context; the queued frame still reaches the
// shared output lane.
export const queuedAckReachesStdio = () => !queuedAck || phase !== "done" || stdioAckDelivered;

// The queued prompt is consumed by exactly one post-wake provider turn.
export const promptRunsExactlyOnce = () =>
	promptDispatches <= 1 && (phase !== "done" || !plainSubmitted || promptDispatches === 1);

// The wake itself remains a single provider turn.
export const wakeRunsOnce = () => wakeDispatches <= 1;
