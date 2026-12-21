// #9224: one watcher change queued for sessions A, B and C in that order.
// B can close or yield to C while busy. Its next idle edge appends one
// retry behind C. A timeout frees only the slot, not the underlying task.
type Session = "a" | "b" | "c"
let next = "a"
let owner = "none"
let active = { a: false, b: false, c: false }
let overdue = { a: false, b: false, c: false }
let warnings = 0
let settled = 0
let busy = false
let closed = false
let deferred = false
let yielded = false
let retryQueued = false
let startedB = 0
let order = 0

function start(id: Session) {
  owner = id
  active[id] = true
  if (id === "b") startedB++
  order = order * 10 + (id === "a" ? 1 : id === "b" ? 2 : 3)
}

// A watcher with no live context, or one busy when its slot arrives,
// returns from reloadPending without requesting a reload.
export function take(busyAtTurn: boolean) {
  if (owner !== "none") return
  if (next === "a") {
    next = "b"
    start("a")
  } else if (next === "b") {
    next = "c"
    if (closed) return
    busy = busyAtTurn
    if (busy) deferred = true
    else start("b")
  } else if (next === "c") {
    next = "empty"
    start("c")
  } else if (retryQueued) {
    retryQueued = false
    if (!closed) start("b")
  }
}

export function idle() {
  if (!busy || closed) return
  busy = false
  yielded = true
  if (deferred) retryQueued = true
  deferred = false
}

export function close() {
  if (closed || startedB > 0) return
  closed = true
  deferred = false
}

// The bound fires at most once per wrapper. The task may never settle.
export function timeout(id: Session) {
  if (owner !== id) return
  overdue[id] = true
  warnings++
  owner = "none"
}

// Both success and failure call the same settle function. Resolving an
// already released promise has no effect on its successor's slot.
export function settle(id: Session) {
  if (!active[id]) return
  active[id] = false
  settled++
  if (owner === id) owner = "none"
}

export const slotMatchesLiveTask = () =>
  (owner === "a") === (active.a && !overdue.a) &&
  (owner === "b") === (active.b && !overdue.b) &&
  (owner === "c") === (active.c && !overdue.c)
export const startedTasksAccountedFor = () =>
  settled + (active.a ? 1 : 0) + (active.b ? 1 : 0) + (active.c ? 1 : 0) ===
  (next === "a" ? 0 : 1) + startedB + (next === "empty" ? 1 : 0)
export const logEachOverrun = () => warnings === (overdue.a ? 1 : 0) + (overdue.b ? 1 : 0) + (overdue.c ? 1 : 0)
export const closedNeverStarts = () => !closed || startedB === 0
export const busyNeverStarts = () => !busy || startedB === 0
export const preserveChange = () =>
  closed || next === "a" || next === "b" || startedB + (deferred ? 1 : 0) + (retryQueued ? 1 : 0) === 1
export const retryFollowsC = () => !yielded || startedB === 0 || order === 132
export const fifo = () =>
  next === "empty" ? order === 13 || order === 123 || order === 132 : order === 0 || order === 1 || order === 12
