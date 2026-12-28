// Persistent file A changed while offline and was muted. B was listening.
// A third watch C represents one buffered command line or first RPC delta.
// Two clean shutdowns are equivalent after the second boot. The store
// absorbs any scheduled checkpoints at shutdown. No crash during a write.
let boot = 1
let a = "absent"
let b = "absent"
let c = "absent"
let userMute = true
let pausedA = false
let pausedB = false
let parked = false
let pending = false
let saved = false
let emitted = 0
let wrongTime = false
let first = "waiting"
let cMute = true
let pausedC = false
let summary = false

function deliver() {
  if (!pending) return
  if (userMute || parked) wrongTime = true
  pending = false
  emitted++
  saved = true
}

export function registerA() {
  if (a !== "absent") return
  pausedA = userMute
  a = "registered"
}

export function registerB() {
  if (b !== "absent") return
  pausedB = false
  b = "registered"
}

export function finishB() {
  if (b !== "registered") return
  b = "restored"
}

export function compareA() {
  if (a !== "registered") return
  a = "restored"
  pending = !saved
  if (!pausedA && !parked) deliver()
}

export function rearmA() {
  if (a === "absent" || !pausedA) return
  userMute = false
  pausedA = false
  if (!parked) deliver()
}

export function park() {
  parked = true
}

export function attach() {
  if (!parked) return
  parked = false
  if (a !== "absent" && !pausedA) deliver()
}

export function registerC() {
  if (c !== "absent") return
  pausedC = cMute
  c = "starting"
}

export function firstLine() {
  if (c === "absent" || c === "ended" || first !== "waiting") return
  first = pausedC ? "dropped" : "delivered"
  if (cMute && first === "delivered") wrongTime = true
}

export function grace() {
  if (c === "starting") c = "restored"
}

export function rearmC() {
  if (c === "absent" || c === "ended" || !pausedC) return
  pausedC = false
  cMute = false
}

export function exitC() {
  if (c !== "starting" && c !== "restored") return
  c = "ended"
  summary = true
}

export function restart() {
  if (boot !== 1 || a !== "restored" || b !== "restored" || c !== "restored") return
  boot++
  a = "absent"
  b = "absent"
  c = "absent"
  pausedA = false
  pausedC = false
  first = "waiting"
  pending = false
  parked = false
}

export const firstSnapshotIsAccurate = () => (a === "absent" || pausedA === userMute) && !pausedB
export const noLateMute = () => c === "absent" || pausedC === cMute
export const mutedDoesNotWake = () => !wrongTime
export const changesSurvive = () => a !== "restored" || pending || emitted === 1
export const onceWhenRearmed = () => a !== "restored" || userMute || parked || emitted === 1
export const neverTwice = () => emitted <= 1
export const checkpointAfterDelivery = () => saved === (emitted === 1)
export const completionStillVisible = () => summary === (c === "ended")
