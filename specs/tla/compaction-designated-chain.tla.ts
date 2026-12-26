// Compaction model choice under a designated session retry-fallback profile (senpi#6175).
// Bounded model: one compaction resolution on a session whose provider account is spent (or has
// recovered), with a usable designated chain rung and a usable outside model both in the registry.
// A session carrying its own profile compacts only on its chain rung or fails typed; a session
// without one keeps today's outside-model fallback.
type Chosen = "none" | "session" | "chain" | "outside" | "failed"

let phase: "idle" | "done" = "idle"
let sessionPolicy = true
let primarySpent = true
let chainUsable = true
let outsideUsable = true
let chosen: Chosen = "none"

export function makeUnpinned() {
	if (phase !== "idle" || !sessionPolicy) return
	sessionPolicy = false
}

export function loseChain() {
	if (phase !== "idle" || !chainUsable) return
	chainUsable = false
}

export function recoverSession() {
	if (phase !== "idle" || !primarySpent) return
	primarySpent = false
}

const outsideAllowed = () => !sessionPolicy

export function resolve() {
	if (phase !== "idle") return
	if (!primarySpent) {
		chosen = "session"
	} else if (!outsideAllowed() && chainUsable) {
		chosen = "chain"
	} else if (!outsideAllowed()) {
		chosen = "failed"
	} else if (outsideUsable) {
		chosen = "outside"
	} else if (chainUsable) {
		chosen = "chain"
	} else {
		chosen = "failed"
	}
	phase = "done"
}

export const designatedNeverUsesOutside = () => !(sessionPolicy && phase === "done" && chosen === "outside")
export const designatedUsesUsableChainRung = () =>
	!(sessionPolicy && phase === "done" && primarySpent && chainUsable) || chosen === "chain"
export const designatedFailsTypedWithoutChain = () =>
	!(sessionPolicy && phase === "done" && primarySpent && !chainUsable) || chosen === "failed"
export const unpinnedKeepsOutsideModel = () =>
	!(sessionPolicy === false && phase === "done" && primarySpent && outsideUsable) || chosen === "outside"
