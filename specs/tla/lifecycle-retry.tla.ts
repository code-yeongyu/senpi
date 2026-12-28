// One prompt with no queued input, three short hints, then a fourth 429 (#8459).
// No manual switch, primary restoration or competing prompt. The final admission
// check can reject a scheduled retry. A dispatched fallback response is terminal.
type Candidate = "none" | "same" | "other"
let phase = "request"
let active = true
let calls = 1
let retries = 0
let waits = 0
let waiting = false
let pendingResponse = false
let rejected = false
let attempt = 0
let schedules = 0
let interruption = "none"
let candidate = "none"
let predicted = false
let parked = false
let summary = false
let children = false
let successor = false
let cause = "none"
let state = "running"
let continuationQueued = false

function publish() {
  continuationQueued = active && predicted
  if (continuationQueued || active) state = "running"
  else if (children) state = "waiting_children"
  else if (cause === "provider-error") state = "failed"
  else if (cause === "clean") state = "done"
  else state = "waiting_human"
}

function failedAttempt(child: boolean) {
  children = children || child
  cause = "provider-error"
  publish()
}

// auto_retry_start opens an abortable wait even when the switch delay is zero (#9230).
function startWait() {
  waits++
  waiting = true
  phase = "backoff"
}

export function shortHint429(child: boolean) {
  if (phase !== "request" || retries === 3) return
  predicted = true
  attempt++
  startWait()
  failedAttempt(child)
}

export function last429(next: Candidate, child: boolean) {
  if (phase !== "request" || retries !== 3) return
  candidate = next
  predicted = next !== "none"
  phase = "threshold"
  failedAttempt(child)
}

export function acceptSummary() {
  if (phase !== "threshold") return
  summary = true
  phase = "fallback"
  publish()
}

export function decide() {
  if (phase !== "fallback") return
  // Only a successful first scan parks the model. Its other thinking levels then drop out.
  parked = candidate !== "none"
  if (candidate === "other") {
    attempt = 1
    startWait()
  } else {
    attempt = 0
    phase = "settled"
  }
  publish()
}

function stopWait() {
  attempt = 0
  waiting = false
  pendingResponse = false
  phase = "settled"
}

export function cancel() {
  if (phase !== "backoff") return
  interruption = "cancelled"
  stopWait()
}

export function elapsed() {
  if (phase !== "backoff") return
  phase = "revalidate"
}

export function revalidate(blocked: boolean) {
  if (phase !== "revalidate") return
  // A required compaction can still refuse the current context window.
  if (blocked) {
    interruption = "blocked"
    stopWait()
    return
  }
  schedules++
  // Only this scheduled request may use the failed response for virtual routing.
  pendingResponse = true
  phase = "scheduled"
}

// A scheduled continuation can still fail before agent_start (#9233).
export function rejectAdmission() {
  if (phase !== "scheduled") return
  stopWait()
  rejected = true
}

export function dispatch() {
  if (phase !== "scheduled") return
  // agent_start clears the wait and prepareRequest consumes the failed response.
  waiting = false
  pendingResponse = false
  calls++
  if (parked) {
    successor = true
    phase = "other"
  } else {
    retries++
    phase = "request"
  }
}

export function endOther(success: boolean) {
  if (phase !== "other") return
  predicted = false
  attempt = 0
  cause = success ? "clean" : "provider-error"
  phase = "settled"
  publish()
}

export function idle() {
  if (phase !== "settled") return
  active = false
  phase = "idle"
  publish()
}

export function childDone() {
  if (!children) return
  children = false
  publish()
}

function ended() {
  return phase === "settled" || phase === "idle"
}

export const settledRunHasNoPhantomRetry = () => active || (!continuationQueued && state !== "running")
export const terminalCause = () => active || children || (successor && cause === "clean") || (state === "failed" && cause === "provider-error")
export const preserveChildren = () => active || !children || state === "waiting_children"
export const interruptedWaitStops = () => interruption === "none" || (ended() && schedules === calls - 1 && waits === calls)
export const rejectionStopsDispatch = () => !rejected || (ended() && schedules === calls && !successor)
export const scheduleBeforeDispatch = () => calls === 1 + schedules - (phase === "scheduled" || rejected ? 1 : 0)
export const waitBeforeSchedule = () => waits === schedules + (phase === "backoff" || phase === "revalidate" || interruption !== "none" ? 1 : 0)
export const retryBudget = () => attempt === (ended() ? 0 : parked ? 1 : waits)
export const visibleWait = () => waiting === (phase === "backoff" || phase === "revalidate" || phase === "scheduled")
export const responseOwnedBySchedule = () => pendingResponse === (phase === "scheduled")
export const boundedAttempts = () => retries <= 3 && waits <= 4 && calls === 1 + retries + (successor ? 1 : 0)
export const noSameModelAfterPark = () => !parked || candidate === "other" || (ended() && !successor && waits === 3)
export const compactionBeforeFallback = () => !parked || summary
export const noLostRecovery = () => active || children || cause !== "clean" || state === "done"
export const liveWork = () => !active || state === "running"
