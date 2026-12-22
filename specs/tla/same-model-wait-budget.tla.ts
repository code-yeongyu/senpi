// Same-model retry wait before fallback (senpi#9420).
// Bounded model: one turn on a transiently failing primary with a healthy fallback.
// An attempt either fails fast (no time) or stalls to the configured stream-start
// bound. A same-model retry is scheduled only while the retry count is under the
// turn budget AND the time spent on this model's failed attempts has not reached
// the same-model wait budget. When either is spent, the turn switches to the
// fallback model, whose answer ends the turn.
type Phase = "idle" | "request" | "wait" | "fallback" | "done"
type Failure = "fast" | "silent"

const STREAM_START_MS = 300_000
const WAIT_BUDGET_MS = 300_000
const MAX_RETRIES = 5
const RETRY_DELAYS_MS = [2250, 4500, 9000, 9000, 9000]

let phase: Phase = "idle"
let model: "primary" | "fallback" = "primary"
let spentMs = 0
let retries = 0
let calls = 0
let answers = 0
let pendingDelayMs = 0

export function start() {
	if (phase !== "idle") return
	phase = "request"
}

function failPrimary(failure: Failure) {
	if (phase !== "request" || model !== "primary") return
	calls++
	spentMs += failure === "silent" ? STREAM_START_MS : 0
	if (retries < MAX_RETRIES && spentMs < WAIT_BUDGET_MS) {
		pendingDelayMs = RETRY_DELAYS_MS[retries] ?? 0
		retries++
		phase = "wait"
		return
	}
	phase = "fallback"
}

export function primaryFailsFast() {
	failPrimary("fast")
}

export function primaryStalls() {
	failPrimary("silent")
}

export function retryDelayElapsed() {
	if (phase !== "wait") return
	spentMs += pendingDelayMs
	pendingDelayMs = 0
	phase = "request"
}

export function switchToFallback() {
	if (phase !== "fallback") return
	model = "fallback"
	phase = "request"
}

export function fallbackAnswers() {
	if (phase !== "request" || model !== "fallback") return
	calls++
	answers++
	phase = "done"
}

export const boundedWaitBeforeFallback = () =>
	spentMs <= WAIT_BUDGET_MS + STREAM_START_MS + Math.max(...RETRY_DELAYS_MS)
export const noEndlessRetry = () => retries <= MAX_RETRIES && calls <= MAX_RETRIES + 2
export const noDuplicateTurn = () => answers <= 1 && (phase !== "done" || answers === 1)
