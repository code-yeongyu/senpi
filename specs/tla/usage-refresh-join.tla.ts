// A forced usage refresh (a person's turn on a held provider, /gpt-account try) arrives while a scheduled
// usage poll pass is in flight. Its caller reads the limit store as soon as the refresh returns, so a
// "refreshed" answer must come from a pass that started after the refresh asked. Bounds: one tick pass,
// one refresh ask, one own pass, no fetch failure; a scheduled tick may start while an ask waits.
type Pass = "idle" | "tick" | "refresh";

let pass: Pass = "idle";
let asked = false;
let ownPassStarted = false;
let sawRequest = false;
let refreshed = false;

export function tickPassStarts() {
	if (pass !== "idle") return;
	pass = "tick";
}

export function tickPassFinishes() {
	if (pass !== "tick") return;
	pass = "idle";
}

export function refreshAsks() {
	if (asked) return;
	asked = true;
}

// The refresh waits while the pass under way is still running; once no pass runs it starts one of its own.
export function ownPassStarts() {
	if (!asked || ownPassStarted || pass !== "idle") return;
	ownPassStarted = true;
	sawRequest = true;
	pass = "refresh";
}

export function ownPassFinishes() {
	if (pass !== "refresh") return;
	pass = "idle";
	refreshed = true;
}

export const answeredAfterOwnPass = () => !refreshed || sawRequest;
