// senpi#9743: a remote call's execution id is forgotten only once its outcome is confirmed.
// A hand without a durable record (`seen`) keeps the id from the invoke until the session's ack arrives: a duplicate
// invoke the transport delivers before that ack is refused, so the tool runs once. The session (`taken`) keeps the
// id until the transport confirms its ack frame: a durable hand that restarts before it recorded the ack replays the
// outcome, and the session acknowledges it again. After the confirmation the id is dropped: a late replay gets no
// ack, and after the ack the hand may forget the id.
// Bounds: one call, at most one duplicate invoke before the ack, one ack, one hand restart before it recorded the
// ack, no timers and no lost transport confirmation.
let seen = false;
let running = false;
let settled = false;
let acked = false;
let duplicateTried = false;
let refused = 0;
let runs = 0;

export function invoke() {
	if (seen || runs > 0) return;
	seen = true;
	running = true;
}

export function runTool() {
	if (!running) return;
	running = false;
	runs += 1;
	settled = true;
}

// A duplicate invoke the transport delivers before the session acknowledged the outcome.
export function invokeDuplicate() {
	if (duplicateTried || !settled || acked) return;
	duplicateTried = true;
	if (seen) {
		refused += 1;
		return;
	}
	// The hand forgot an id whose call it still runs: the duplicate is taken on and runs again.
	seen = true;
	runs += 1;
}

export function ackRecorded() {
	if (!settled || acked) return;
	acked = true;
	seen = false;
}

let taken = false;
let ackSent = false;
let ackConfirmed = false;
let handRestarted = false;
let replayed = false;
let reacked = false;

export function takeOutcome() {
	if (ackSent) return;
	ackSent = true;
	taken = true;
}

// The transport confirms the session's ack frame: the hand recorded it, so the session may forget the id.
export function ackConfirmedByTransport() {
	if (!ackSent || ackConfirmed || handRestarted) return;
	ackConfirmed = true;
	taken = false;
}

// The durable hand dies before it recorded the ack; its record still holds the settled outcome.
export function handRestarts() {
	if (!ackSent || ackConfirmed || handRestarted) return;
	handRestarted = true;
}

// The restarted hand replays the outcome; the session acknowledges a call it still remembers.
export function replayOutcome() {
	if (!handRestarted || replayed) return;
	replayed = true;
	if (taken) reacked = true;
}

export const callRunsAtMostOnce = () => runs <= 1;
export const unrecordedReplayIsAcknowledged = () => !replayed || reacked;
export const confirmedAckReleasedTaken = () => !ackConfirmed || !taken;
