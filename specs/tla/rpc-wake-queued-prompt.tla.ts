// RPC wake admission (#9274): a monitor/engine triggerTurn wake owns both its
// asynchronous startup gap and its active streaming phase; a plain prompt
// arriving in either phase is acknowledged as queued immediately and executes
// exactly once, even if the wake exits before admission.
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
	if ((phase !== "wake-admitting" && phase !== "wake-running") || plainSubmitted) return;
	plainSubmitted = true;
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

export function failWakeBeforeAdmit() {
	if (phase !== "wake-admitting") return;
	if (plainQueued && !stdioAckDelivered) return;
	phase = "done";
	wakeClaim = false;
	if (plainQueued) {
		promptDispatches++;
		plainQueued = false;
	}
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

export const queuedAckIsImmediate = () =>
	!plainSubmitted || (phase !== "wake-admitting" && phase !== "wake-running") || queuedAck;

export const queuedAckReachesStdio = () => !queuedAck || phase !== "done" || stdioAckDelivered;

export const promptRunsExactlyOnce = () =>
	promptDispatches <= 1 && (phase !== "done" || !plainSubmitted || promptDispatches === 1);

export const wakeRunsOnce = () => wakeDispatches <= 1;
