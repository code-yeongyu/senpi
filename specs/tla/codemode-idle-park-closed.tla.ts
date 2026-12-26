// Closed-kernel runs reject through the promise boundary, so idle parking and waiters settle.
let phase = "ready"
let inFlight = 0
let waiting = "none"
let result = "none"

export function submit() {
  if (phase !== "ready") return
  inFlight++
  waiting = "cell"
  phase = "running"
}

export function runRejects() {
  if (phase !== "running") return
  result = "rejected"
  waiting = "none"
  inFlight--
  phase = "ready"
}

export function cancelWaiting() {
  if (waiting !== "cell") return
  waiting = "cancelled"
  inFlight--
  phase = "ready"
}

export function park() {
  if (phase !== "ready" || inFlight !== 0) return
  phase = "parked"
}

export function restart() {
  if (phase !== "parked") return
  phase = "ready"
}

export const noInFlightLeak = () => inFlight >= 0 && (phase === "running" || inFlight === 0)
export const waitingCellSettles = () => waiting !== "cell" || phase === "running" || result === "rejected"
export const parksOnlyWhenIdle = () => phase !== "parked" || inFlight === 0
