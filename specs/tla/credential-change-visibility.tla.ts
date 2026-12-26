// #6511: another process saves or removes a sign-in while a session is open. An odd
// revision of the store holds a sign-in, an even one holds none. Two callers read
// availability at once; one turn runs on the credential it started with.
type Caller = "a" | "b"
let store = 0
let snapshot = 0
let recorded = 0
let started = 0
let published = 0
let step = { a: "idle", b: "idle" }
let seq = { a: 0, b: 0 }
let revision = { a: 0, b: 0 }
let read = { a: 0, b: 0 }
let asked = { a: 0, b: 0 }
let answered = { a: -1, b: -1 }
let turn = "idle"
let turnKey = 0
let turnStore = 0
let turnsStarted = 0
let turnsFinished = 0

export function saveOrRemove() {
  if (store === 3) return
  store++
}

// An unchanged revision answers from the snapshot; a changed one starts a pass that
// records the revision before it reads the credentials.
export function ask(id: Caller) {
  if (step[id] !== "idle") return
  asked[id] = store
  if (recorded === store) {
    answered[id] = snapshot
    step[id] = "answered"
    return
  }
  started++
  seq[id] = started
  revision[id] = store
  step[id] = "reading"
}

export function readCredentials(id: Caller) {
  if (step[id] !== "reading") return
  read[id] = store
  step[id] = "read"
}

// A pass gives way only to a newer one that has already published.
export function publish(id: Caller) {
  if (step[id] !== "read") return
  if (seq[id] >= published) {
    published = seq[id]
    snapshot = read[id]
    recorded = revision[id]
  }
  answered[id] = snapshot
  step[id] = "answered"
}

// The request reads the store itself, whatever the snapshot says.
export function startTurn() {
  if (turn !== "idle" || store % 2 === 0) return
  turn = "running"
  turnKey = store
  turnStore = store
  turnsStarted++
}

export function finishTurn() {
  if (turn !== "running") return
  turn = "finished"
  turnsFinished++
}

export const answerSeesEarlierSave = () =>
  (answered.a === -1 || answered.a >= asked.a) && (answered.b === -1 || answered.b >= asked.b)
export const recordedNeverAhead = () => recorded <= snapshot
export const removedSignInStartsNoTurn = () => turn === "idle" || turnKey % 2 === 1
export const turnStartsOnCurrentKey = () => turnKey === turnStore
export const changeEndsNoTurn = () => turnsStarted === turnsFinished + (turn === "running" ? 1 : 0)
