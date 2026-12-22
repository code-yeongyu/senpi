// Turn after a turn-level fallback returns to the primary whose circuit is open (senpi#9431).
// Bounded model: one turn that starts on the chosen model (primary) while its circuit breaker is
// still open from this session's own failure, with a healthy fallback rung available. The first
// request on that model is the probe: its first provider-health failure must go straight to the
// fallback instead of spending same-model retries, and a recovered primary must answer and stay.
type Phase = "idle" | "request" | "wait" | "fallback" | "done"
type Model = "primary" | "fallback"

let phase: Phase = "idle"
let model: Model = "primary"
let circuitOpen = true
let primaryHealthy = false
let probeActive = false
let primaryCalls = 0
let retries = 0
let answers = 0

export function recoverPrimary() {
	if (phase !== "idle" || primaryHealthy) return
	primaryHealthy = true
}

export function startTurn() {
	if (phase !== "idle") return
	probeActive = circuitOpen
	phase = "request"
}

export function primaryFails() {
	if (phase !== "request" || model !== "primary" || primaryHealthy) return
	primaryCalls++
	if (probeActive) {
		phase = "fallback"
		return
	}
	if (retries < 5) {
		retries++
		phase = "wait"
		return
	}
	phase = "fallback"
}

export function retryDelayElapsed() {
	if (phase !== "wait") return
	phase = "request"
}

export function fallbackSwitches() {
	if (phase !== "fallback") return
	model = "fallback"
	phase = "request"
}

export function fallbackAnswers() {
	if (phase !== "request" || model !== "fallback") return
	answers++
	phase = "done"
}

export function primaryAnswers() {
	if (phase !== "request" || model !== "primary" || !primaryHealthy) return
	primaryCalls++
	answers++
	phase = "done"
}

export const probeTurnHasSingleAttempt = () => primaryCalls <= 1
export const noDuplicateTurn = () => answers <= 1 && (phase !== "done" || answers === 1)
export const recoveredPrimaryStays = () => !primaryHealthy || model === "primary"
