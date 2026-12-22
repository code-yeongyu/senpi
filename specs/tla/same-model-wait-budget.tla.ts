// Same-model retry wait before fallback (senpi#9420).
// Bounded model: one turn on a transiently failing primary with two fallback rungs behind it. A rung
// is a model at a thinking level. An attempt either fails fast (no attempt time) or stalls to the
// configured stream-start bound; a 429 follows the same transition as any other retryable failure.
// A same-model retry is scheduled while the retry count is under the turn budget, and — when another
// rung is available — only while the attempt time already spent on this rung is under the same-model
// wait budget. Retry delays are bounded separately and never count as attempt time. A failure that
// cannot retry switches to the next rung, which starts with a fresh wait budget. When that switch is
// refused, or no rung is available (no chain, or every rung unavailable), the retry-count budget is
// spent exactly as before and the turn fails only after it runs out.
type Phase = "idle" | "request" | "wait" | "fallback" | "done" | "failed"
type Failure = "fast" | "silent"

const STREAM_START_MS = 300_000
const WAIT_BUDGET_MS = 300_000
const MAX_RETRIES = 5
const RETRY_DELAYS_MS = [2250, 4500, 9000, 9000, 9000]

let phase: Phase = "idle"
let rungsLeft = 2
let attemptMs = 0
let rungElapsedMs = 0
let retries = 0
let rungCalls = 0
let answers = 0
let pendingDelayMs = 0

export function start() {
	if (phase !== "idle") return
	phase = "request"
}

export function loseFallback() {
	if (phase !== "idle" || rungsLeft === 0) return
	rungsLeft = 0
}

function scheduleRetry() {
	pendingDelayMs = RETRY_DELAYS_MS[retries] ?? 0
	retries++
	phase = "wait"
}

function failAttempt(failure: Failure) {
	if (phase !== "request") return
	rungCalls++
	const cost = failure === "silent" ? STREAM_START_MS : 0
	attemptMs += cost
	rungElapsedMs += cost
	const canRetry = retries < MAX_RETRIES && (rungsLeft === 0 || attemptMs < WAIT_BUDGET_MS)
	if (canRetry) {
		scheduleRetry()
		return
	}
	phase = rungsLeft > 0 ? "fallback" : "failed"
}

export function attemptFailsFast() {
	failAttempt("fast")
}

export function attemptStalls() {
	failAttempt("silent")
}

export function retryDelayElapsed() {
	if (phase !== "wait") return
	rungElapsedMs += pendingDelayMs
	pendingDelayMs = 0
	phase = "request"
}

export function switchToFallback() {
	if (phase !== "fallback") return
	rungsLeft--
	retries = 1
	attemptMs = 0
	rungElapsedMs = 0
	rungCalls = 0
	phase = "request"
}

export function switchRefused() {
	if (phase !== "fallback") return
	rungsLeft = 0
	if (retries < MAX_RETRIES) {
		scheduleRetry()
		return
	}
	phase = "failed"
}

export function attemptAnswers() {
	if (phase !== "request") return
	rungCalls++
	answers++
	phase = "done"
}

export const boundedWaitBeforeFallback = () =>
	rungsLeft === 0 || rungElapsedMs <= WAIT_BUDGET_MS + STREAM_START_MS + Math.max(...RETRY_DELAYS_MS)
export const freshBudgetPerRung = () =>
	phase !== "fallback" || retries >= MAX_RETRIES || rungElapsedMs >= WAIT_BUDGET_MS
export const noEarlyEnd = () => phase !== "failed" || retries >= MAX_RETRIES
export const noEndlessRetry = () => retries <= MAX_RETRIES && rungCalls <= MAX_RETRIES + 1
export const noDuplicateTurn = () => answers <= 1 && (phase !== "done" || answers === 1)
