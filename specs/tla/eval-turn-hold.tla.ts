// How long one interactive eval call may hold its turn, and what ends that hold without ending the cell (senpi#9412).
// The foreground window is two ticks. A tick runs the timers that are due: the kill deadline first, then the detach.
type OnTimeout = "detach" | "error"
type Budget = "short" | "long"
type Slot = "free" | "taken"

let cell = "none"
let turn = "free"
let detachAt = 0
let killAt = 0
let now = 0
let slot = "free"
let message = "none"
let returned = 0
let notified = 0

// A detached call answers "detached" and its turn goes on; the cell itself keeps running.
function detach() {
  turn = "free"
}

// The cell ended. A call that still holds its turn returns the result; a detached one sends a notification.
function report() {
  if (turn === "held") returned++
  else notified++
  turn = "free"
}

export function start(onTimeout: OnTimeout, budget: Budget, slots: Slot) {
  if (cell !== "none") return
  cell = "running"
  turn = "held"
  detachAt = onTimeout === "error" ? 2 : 1
  killAt = budget === "short" ? 1 : 4
  slot = slots
}

export function queueMessage() {
  if (turn !== "held" || message !== "none") return
  message = slot === "free" ? "detaches" : "refused"
  if (slot === "free") detach()
}

export function slotFrees() {
  if (slot !== "taken") return
  slot = "free"
}

export function tick() {
  if (cell !== "running") return
  now++
  if (now === killAt) {
    cell = "killed"
    report()
    return
  }
  if (turn !== "held" || now < detachAt) return
  if (slot === "free") detach()
  else if (now >= 2) {
    cell = "cancelled"
    report()
  }
}

export function completes() {
  if (cell !== "running") return
  cell = "completed"
  report()
}

export const turnFreeByWindow = () => now < 2 || turn === "free"
export const messageFreesTurn = () => message !== "detaches" || turn === "free"
export const deadlineStillKills = () => cell !== "running" || now < killAt
export const endsWithOneReport = () => returned + notified === (cell === "none" || cell === "running" ? 0 : 1)
