// Run with npx tla@0.0.24 packages/ai/test/anthropic-recovery.tla.ts
// Pre-stream payload repairs only. Two search IDs stand for separate expired replays.
// Transport retries and forced tool choice have independent budgets.
type Rejection = "control" | "binding" | "unsigned" | "reference" | "searchA" | "searchB";
const repaired = new Set<Rejection>();
let attempts = 1;
let done = false;
let last: Rejection | "none" = "none";

export const reject = (reason: Rejection) => {
	if (done) return;
	last = reason;
	if (repaired.has(reason)) {
		done = true;
	} else {
		repaired.add(reason);
		attempts += 1;
	}
};

export const successOrUnrelatedFailure = () => {
	done = true;
};

export const noMissedRepair = () => last === "none" || repaired.has(last);
export const bounded = () => attempts <= 7;
export const progress = () => attempts === repaired.size + 1;
