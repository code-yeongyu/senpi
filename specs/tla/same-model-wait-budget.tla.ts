// Same-model retry wait before fallback (senpi#9420).
// Bounded model: one turn on a transiently failing primary. An attempt either fails fast (no
// attempt time) or stalls to the configured stream-start bound. A same-model retry is scheduled
// while the retry count is under the turn budget, and — when a fallback is available — only while
// the attempt time already spent on this model is under the same-model wait budget. Retry delays
// are bounded separately and never count as attempt time. With a fallback available, a failure
// that cannot retry switches to the fallback model, whose answer ends the turn. Without one (no
// chain, or every rung unavailable), the retry-count budget is spent exactly as before and the
// turn fails only after it runs out.
type Phase = "idle" | "request" | "wait" | "fallback" | "done" | "failed"
type Failure = "fast" | "silent"

const STREAM_START_MS = 300_000
const WAIT_BUDGET_MS = 300_000
const MAX_RETRIES = 5
const RETRY_DELAYS_MS = [2250, 4500, 9000, 9000, 9000]

let phase: Phase = "idle"
let model: "primary" | "fallback" = "primary"
let fallbackAvailable = true
let attemptMs = 0
let elapsedMs = 0
let retries = 0
let calls = 0
let answers = 0
let pendingDelayMs = 0

export function start() {
	if (phase !== "idle") return
	phase = "request"
}

export function loseFallback() {
	if (phase !== "idle" || !fallbackAvailable) return
	fallbackAvailable = false
}

function failPrimary(failure: Failure) {
	if (phase !== "request" || model !== "primary") return
	calls++
	const cost = failure === "silent" ? STREAM_START_MS : 0
	attemptMs += cost
	elapsedMs += cost
	const canRetry = retries < MAX_RETRIES && (!fallbackAvailable || attemptMs < WAIT_BUDGET_MS)
	if (canRetry) {
		pendingDelayMs = RETRY_DELAYS_MS[retries] ?? 0
		retries++
		phase = "wait"
		return
	}
	phase = fallbackAvailable ? "fallback" : "failed"
}

export function primaryFailsFast() {
	failPrimary("fast")
}

export function primaryStalls() {
	failPrimary("silent")
}

export function retryDelayElapsed() {
	if (phase !== "wait") return
	elapsedMs += pendingDelayMs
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
	!fallbackAvailable || elapsedMs <= WAIT_BUDGET_MS + STREAM_START_MS + Math.max(...RETRY_DELAYS_MS)
export const noEarlyEnd = () => phase !== "failed" || retries >= MAX_RETRIES
export const noEndlessRetry = () => retries <= MAX_RETRIES && calls <= MAX_RETRIES + 2
export const noDuplicateTurn = () => answers <= 1 && (phase !== "done" || answers === 1)
