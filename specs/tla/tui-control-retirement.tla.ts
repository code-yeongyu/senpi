// A reload can retire the first generation while the host is still registering
// its endpoint. The host serializes opens, but handing the registration back
// to its generation and finishing asynchronous teardown can both run late.
// Model the record subscriptions, not the JS collector or the socket protocol.
type Owner = "first" | "next"
let phase = { first: "queued", next: "absent" }
let retired = { first: false, next: false }
let subscribed = { first: false, next: false }
let released = { first: 0, next: 0 }
let active = "none"
let failedClose = { first: false, next: false }
let handle = { first: false, next: false }
let pendingWake = { first: false, next: false }
let staleDrain = false

function release(owner: Owner) {
  if (!subscribed[owner]) return
  subscribed[owner] = false
  released[owner]++
}

function close(owner: Owner) {
  if (phase[owner] === "closing" || phase[owner] === "closed") return
  // Stop the sources before waiting for socket close or file cleanup.
  release(owner)
  phase[owner] = "closing"
}

export function retire(owner: Owner) {
  if (phase[owner] === "absent" || retired[owner]) return
  retired[owner] = true
  if (owner === "first") phase.next = "queued"
  if (phase[owner] === "owned") close(owner)
}

export function begin(owner: Owner) {
  if (phase[owner] !== "queued" || active !== "none") return
  if (owner === "next" && phase.first !== "closed") return
  phase[owner] = "opening"
  subscribed[owner] = true
}

export function opened(owner: Owner, failed: boolean) {
  if (phase[owner] !== "opening") return
  if (failed) {
    release(owner)
    phase[owner] = "closed"
    return
  }
  active = owner
  phase[owner] = "returning"
}

export function handoff(owner: Owner) {
  if (phase[owner] !== "returning") return
  if (retired[owner]) close(owner)
  else {
    phase[owner] = "owned"
    handle[owner] = true
  }
}

export function dispose(owner: Owner) {
  if (phase[owner] === "owned") close(owner)
}

// A caller can dispose a handle after another actor has already closed it.
export function releaseHandle(owner: Owner) {
  if (!handle[owner]) return
  handle[owner] = false
  close(owner)
}

export function settled(owner: Owner, failed: boolean) {
  if (phase[owner] !== "closing") return
  failedClose[owner] = failed
  // The host drops the binding in finally, including a failed header discard.
  if (active === owner) active = "none"
  phase[owner] = "closed"
}

export function inbox(owner: Owner) {
  if (active !== owner || !subscribed[owner]) return
  pendingWake[owner] = true
}

// A delivery scheduled while the endpoint was live may reach drain after
// retire(). The generation guard in createSessionControlActions runs here.
export function drain(owner: Owner) {
  if (!pendingWake[owner]) return
  pendingWake[owner] = false
  if (retired[owner] || !subscribed[owner]) return
  if (active !== owner || (owner === "first" && phase.next !== "absent")) staleDrain = true
}

export const oneSubscriber = () => !subscribed.first || !subscribed.next
export const failureCannotPin = () => !(failedClose.first && active === "first") && !(failedClose.next && active === "next")
export const firstReleased = () => phase.first !== "closed" || (!subscribed.first && active !== "first" && released.first === 1)
export const nextReleased = () => phase.next !== "closed" || (!subscribed.next && active !== "next" && released.next === 1)
export const noRetiredOwner = () => !(retired.first && phase.first === "owned") && !(retired.next && phase.next === "owned")
export const liveSuccessor = () => phase.next !== "owned" || (active === "next" && subscribed.next)
export const noStaleDrain = () => !staleDrain
