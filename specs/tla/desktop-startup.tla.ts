// #10019: one dormant park, a racing close and two hold epochs of one Desktop endpoint.
let held = true
let epoch = 1
let closing = false
let stopped = false
let pending = false
let loaded = false
let requests = 0
let early = false
let stale = false

// The controller owns the close until the park is cleared.
export function beginClose() {
  if (!held || stopped || loaded || closing) return
  closing = true
}

export function endClose() {
  if (!closing) return
  closing = false
  stopped = true
}

// A duplicate or late readiness signal must not release a later startup.
export function release(observed: 1 | 2) {
  if (!held || closing || observed !== epoch) return
  if (observed !== epoch) stale = true
  held = false
  if (!stopped && !loaded) pending = true
}

export function rearm() {
  if (held || epoch === 2) return
  held = true
  epoch = 2
}

// The scan can finish its file reads after another hold has arrived.
export function reopen() {
  if (!pending || held || stopped || loaded) return
  pending = false
  loaded = true
  if (held) early = true
  requests++
}

export const controlsFirst = () => !early
export const noStaleRelease = () => !stale
export const stopWins = () => !stopped || requests === 0
export const oneOpen = () => requests <= 1
