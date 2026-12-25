// Input is recorded before it enters the queue (senpi#9466). The run or auto-compaction it was meant for may take its
// last look at the queue and end while the record is written. A prompt start or wake turn may hold the queue meanwhile.
type Work = "running" | "looked" | "idle"
type Input = "absent" | "recording" | "queued" | "delivered"
let work: Work = "running"
let input: Input = "absent"
let checked = false
let otherStart = "none"
let deliveries = 0

function deliver() {
  input = "delivered"
  deliveries++
  work = "running"
}

export function submit() {
  if (input !== "absent" || work === "idle") return
  input = "recording"
}

export function lastLook() {
  if (work !== "running") return
  if (input === "queued") deliver()
  else work = "looked"
}

export function settle() {
  if (work !== "looked") return
  // The core looks once more when the listeners of the run's end are done.
  if (input === "queued") deliver()
  else work = "idle"
}

export function claimOtherStart() {
  if (work !== "idle" || otherStart !== "none") return
  otherStart = "pending"
}

export function runOtherStart() {
  if (otherStart !== "pending") return
  otherStart = "done"
  if (input === "queued") deliver()
  else work = "running"
}

export function recorded() {
  if (input !== "recording") return
  input = "queued"
}

export function checkQueue() {
  if (input === "absent" || input === "recording" || checked) return
  checked = true
  if (input === "queued" && work === "idle" && otherStart !== "pending") deliver()
}

export const deliveredAtMostOnce = () => deliveries <= 1
export const consumedWhenDelivered = () => deliveries === 0 || input === "delivered"
export const noStrandedInput = () => !(checked && input === "queued" && work === "idle" && otherStart !== "pending")
export const checkLeavesPendingStart = () => !(otherStart === "pending" && work === "running")
