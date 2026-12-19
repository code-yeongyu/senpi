// One failed turn, one queued follow-up and one retry wait (#3900).
// A full stop holds the input. A stop that keeps the input can release it
// only after settling this turn. Cancelling just the retry can admit it now.
type Decision = "retry" | "cancel" | "stop" | "keep"
let phase = "failed"
let input = "absent"
let action = "none"
let retryPending = false
let turnActive = false
let originalRequests = 1
let deliveries = 0
let settlements = 0

export function queueFollowUp() {
  if (input !== "absent" || (phase !== "failed" && phase !== "waiting")) return
  input = "queued"
}

export function waitForRetry() {
  if (phase !== "failed") return
  phase = "waiting"
  retryPending = true
}

export function removeFollowUp() {
  if (input !== "queued" || (phase !== "waiting" && phase !== "admit" && phase !== "scheduled")) return
  input = "removed"
}

export function endWait(decision: Decision) {
  if (phase !== "waiting") return
  retryPending = false
  action = decision
  phase = "admit"
}

export function admit() {
  if (phase !== "admit") return
  if (action === "retry" || (action === "cancel" && input === "queued")) {
    turnActive = true
    phase = "scheduled"
    return
  }
  settlements++
  if (input === "queued") input = action === "keep" ? "reserved" : "held"
  phase = "idle"
}

export function releaseKeptInput() {
  if (phase !== "idle" || input !== "reserved") return
  input = "queued"
  turnActive = true
  phase = "scheduled"
}

export function dispatch() {
  if (phase !== "scheduled") return
  if (action === "retry") originalRequests++
  if (input === "queued") {
    input = "delivered"
    deliveries++
  }
  phase = "running"
}

export function finish() {
  if (phase !== "running") return
  turnActive = false
  settlements++
  phase = "done"
}

export const neverActiveAndRetrying = () => !(turnActive && retryPending)
export const neverDuplicateDispatch = () => deliveries <= 1 && (deliveries === 0 || input === "delivered")
export const noResendAfterCancellation = () => action === "retry" || originalRequests === 1
export const fullStopHoldsInput = () => action !== "stop" || (!turnActive && deliveries === 0)
export const keptInputGetsOwnTurn = () => action !== "keep" || !turnActive || settlements === 1
export const noStrandedInput = () =>
  (phase !== "idle" && phase !== "done") ||
  (input !== "queued" && (input !== "held" || action === "stop") && (input !== "reserved" || action === "keep"))
export const retryReachesProvider = () => phase !== "done" || action !== "retry" || originalRequests === 2
