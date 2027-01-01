// #9248: one shared file key. A holds its lock. B and C register in that order,
// possibly through different copies of the engine. Each waitTurn race is
// represented by its winner, not the individual promise microtasks.
type Slot = "a" | "b" | "c"
type Waiter = "b" | "c"
let tail = "a"
let previous = { b: "none", c: "none" }
let caller = { a: "holding", b: "new", c: "new" }
let released = { a: false, b: false, c: false }
let relay = { b: false, c: false }
let rejections = 0
let stuck = "none"

function free(id: Slot) {
  released[id] = true
  if (tail === id) tail = "none"
}

// The caller rejects now. currentQueue.then(release) keeps the queued
// slot in the chain until its predecessor has actually finished.
function reject(id: Waiter, reason: "aborted" | "stuck") {
  caller[id] = reason
  rejections++
  relay[id] = true
}

export function register(id: Waiter) {
  if (caller[id] !== "new" || (id === "c" && caller.b === "new")) return
  previous[id] = tail
  tail = id
  caller[id] = "waiting"
  if (stuck !== "none") reject(id, "stuck")
}

export function abort(id: Waiter) {
  if (caller[id] === "waiting") reject(id, "aborted")
}

function holds(id: Slot) {
  return caller[id] === "holding" || caller[id] === "stalled"
}

export function markStuck(id: Slot) {
  if (caller[id] !== "holding") return
  caller[id] = "stalled"
  stuck = id
  if (caller.b === "waiting") reject("b", "stuck")
  if (caller.c === "waiting") reject("c", "stuck")
}

export function release(id: Slot) {
  if (!holds(id)) return
  caller[id] = "finished"
  stuck = "none"
  free(id)
}

export function turn(id: Waiter) {
  if (previous[id] === "a" && !released.a) return
  if (previous[id] === "b" && !released.b) return
  if (caller[id] === "waiting") caller[id] = "holding"
  else if (relay[id]) {
    relay[id] = false
    free(id)
  }
}

function rejected(id: Waiter) {
  return caller[id] === "aborted" || caller[id] === "stuck"
}

export const fifo = () =>
  ((!holds("b") && !released.b) || released.a) &&
  ((!holds("c") && !released.c) || released.b)
export const retainedUntilRelease = () =>
  released.a === (caller.a === "finished") &&
  (rejected("b") || released.b === (caller.b === "finished")) &&
  (rejected("c") || released.c === (caller.c === "finished"))
export const newestSlotOwnsTail = () => tail ===
  (caller.c !== "new" && !released.c ? "c" : caller.b !== "new" && !released.b ? "b" : !released.a ? "a" : "none")
export const rejectionIsFinal = () => rejections === (rejected("b") ? 1 : 0) + (rejected("c") ? 1 : 0)
export const noStrandedSlot = () =>
  (!rejected("b") || relay.b !== released.b) && (!rejected("c") || relay.c !== released.c)
export const stuckOwnsLock = () =>
  (stuck === "a") === (caller.a === "stalled") &&
  (stuck === "b") === (caller.b === "stalled") &&
  (stuck === "c") === (caller.c === "stalled")
export const stuckRefusesWaiters = () => stuck === "none" || (caller.b !== "waiting" && caller.c !== "waiting")
