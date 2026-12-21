// ReplaceableKernel at b8208a2e25 with the queue handoff fix.
// One interrupted cell X, two FIFO waiters A/B, and one arrival C. A ready
// interpreter may call onStarted inline. During transfer a caller can submit,
// cancel, or close. A failed start gives C one fresh attempt. Completion is
// an explicit action, so a deliberately blocked interpreter is not a leak.
let phase = "old"
let x = "running"
let a = "queued"
let b = "queued"
let c = "new"
let stop = false
let bStarted = false
let overtook = false
let starts = 0
let owner = 0
let lateFinalizer = false

function pending(cell: string) {
  return cell === "queued" || cell === "held"
}

function failWaiters() {
  if (pending(a)) a = "failed"
  if (pending(b)) b = "failed"
  if (pending(c)) c = "failed"
}

export function death() {
  if (phase !== "old") return
  x = "interrupted"
  phase = "starting"
  a = "held"
  if (b === "queued") b = "held"
  if (c === "queued") c = "held"
  starts++
  owner = starts
}

export function launch(ok: boolean) {
  if (phase !== "starting") return
  if (ok) {
    phase = "handoff"
    return
  }
  owner = 0
  failWaiters()
  phase = "unavailable"
  if (starts === 1) lateFinalizer = true
}

export function submit() {
  if (c !== "new" || phase === "closed") return
  if (phase === "unavailable") {
    starts++
    owner = starts
    phase = "starting"
  }
  c = owner === 0 ? "queued" : "held"
}

export function stopB() {
  if (!pending(b)) return
  stop = true
  b = "cancelled"
}

export function transfer() {
  if (phase !== "handoff") return
  if (a === "held") a = "running"
  else if (b === "held") b = "queued"
  else if (c === "held") c = "queued"
  else {
    phase = "ready"
    owner = 0
    if (starts === 1) lateFinalizer = true
  }
}

export function finalizeFirst() {
  if (!lateFinalizer || phase === "handoff") return
  if (owner === 1) owner = 0
  lateFinalizer = false
}

export function completeOrStart() {
  if (phase !== "ready") return
  if (a === "running") a = "done"
  else if (b === "queued") {
    bStarted = true
    b = "running"
  }
  else if (b === "running") b = "done"
  else if (c === "queued") {
    overtook = pending(a) || pending(b)
    c = "running"
  }
  else if (c === "running") c = "done"
}

export function close() {
  if (phase === "closed") return
  failWaiters()
  if (x === "running") x = "closed"
  if (a === "running") a = "closed"
  if (b === "running") b = "closed"
  if (c === "running") c = "closed"
  owner = 0
  phase = "closed"
}

export const heldHasDispatcher = () => (a !== "held" && b !== "held" && c !== "held") || owner > 0
export const activeStartHasOwner = () => (phase !== "starting" && phase !== "handoff") || owner === starts
export const stopIsFinal = () => !stop || (b === "cancelled" && !bStarted)
export const closedHasNoWaiters = () => phase !== "closed" || (!pending(a) && !pending(b) && !pending(c))
export const olderCellsFirst = () => !overtook && (c !== "queued" || (a !== "held" && b !== "held"))
export const oneRetry = () => starts <= 2 && (starts !== 2 || a === "failed")
export const noReplay = () => phase === "old" || (x !== "running" && x !== "queued" && x !== "held")
