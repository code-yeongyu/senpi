// One failed turn, one queued follow-up and one retry wait (#3900).
// Ordinary abortKeep resumes at idle. RPC Stop with keepQueued (#7983)
// also needs the caller to release, and parks an automatic peer until done.
type Decision = "retry" | "cancel" | "stop" | "abortKeep" | "keep"
let phase = "failed"
let input = "absent"
let action = "none"
let retryPending = false
let turnActive = false
let originalRequests = 1
let deliveries = 0
let settlements = 0
let pending = false
let released = false
let admissionHeld = false
let automatic = "absent"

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
  if (input !== "queued") return
  if (!pending && phase !== "waiting" && phase !== "admit" && phase !== "scheduled") return
  input = pending ? "withdrawn" : "removed"
}

export function endWait(decision: Decision) {
  if (phase !== "waiting") return
  retryPending = false
  action = decision
  if (decision === "keep") {
    automatic = "held"
    pending = input === "queued"
  }
  phase = "admit"
}

function schedule() {
  turnActive = true
  phase = "scheduled"
}

function startKept() {
  if (settlements === 0 || !released) return
  pending = false
  if (input !== "withdrawn") {
    automatic = "parked"
    schedule()
  }
  admissionHeld = false
}

export function admit() {
  if (phase !== "admit") return
  if (action === "retry" || (action === "cancel" && input === "queued")) {
    schedule()
    return
  }
  settlements++
  phase = "idle"
  if (pending) {
    admissionHeld = true
    startKept()
  } else if (input === "queued") {
    if (action === "abortKeep") schedule()
    else input = "held"
  }
}

export function releaseKeptInput() {
  if (!pending || released) return
  released = true
  startKept()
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
  if (automatic === "parked") automatic = "held"
  phase = "done"
}

export const neverActiveAndRetrying = () => !(turnActive && retryPending)
export const neverDuplicateDispatch = () => deliveries <= 1 && (deliveries === 0 || input === "delivered")
export const noResendAfterCancellation = () => action === "retry" || originalRequests === 1
export const fullStopHoldsInput = () => action !== "stop" || (!turnActive && deliveries === 0)
export const keptInputGetsOwnTurn = () =>
  !turnActive || (action !== "keep" && action !== "abortKeep") || (settlements === 1 && (action !== "keep" || released))
export const keptInputStarts = () => !released || settlements === 0 || input !== "queued" || turnActive
export const withdrawalWins = () => input !== "withdrawn" || !turnActive
export const releaseUnblocksAdmission = () => !released || !admissionHeld
export const heldUntilRelease = () => phase !== "idle" || !pending || admissionHeld
export const automaticStaysHeld = () => action !== "keep" || automatic === (turnActive ? "parked" : "held")
export const dispatchConsumesInput = () =>
  phase !== "running" || (input !== "queued" && (input !== "delivered" || deliveries === 1))
export const noStrandedInput = () =>
  (phase !== "idle" && phase !== "done") ||
  ((input !== "queued" || (pending && !released)) && (input !== "held" || action === "stop"))
export const retryReachesProvider = () => phase !== "done" || action !== "retry" || originalRequests === 2
