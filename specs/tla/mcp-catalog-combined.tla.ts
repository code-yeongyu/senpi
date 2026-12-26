// One cached lazy name belongs to the first session. The starting server
// owns a single catalog claim. A timeout returns control to the session,
// allowing activation before refresh. A second binding may join or close.
// The only catalog change is permanent removal of this name.
let generation = 0
let live = true
let startup = "waiting"
let list = -1
let removed = false
let a = "stub"
let promoted = false
let b = "absent"
let replay = false
let registrations = 0
let claim = true
let staleWrite = false
let staleBinding = false

function register() {
  a = removed ? "gone" : promoted ? "active" : "stub"
  if (b !== "absent" && b !== "closed") b = removed ? "gone" : replay ? "active" : "stub"
}

export function timeout() {
  if (live && startup === "waiting") startup = "deferred"
}

export function attachB(fromHistory: boolean) {
  if (!live || b !== "absent") return
  replay = fromHistory
  b = removed ? "gone" : replay ? "active" : "stub"
}

export function closeB() {
  if (b !== "absent") b = "closed"
}

export function invokeA() {
  if (!live || startup === "waiting" || a !== "stub") return
  promoted = true
  a = "active"
}

export function listTools() {
  if (!live || list >= 0 || removed) return
  list = generation
}

export function reconnect() {
  if (!live || generation !== 0) return
  generation++
}

export function finishList(drop: boolean) {
  if (list < 0) return
  const owner = list
  list = -1
  if (!live || owner !== generation) {
    claim = false
    return
  }
  const closed = b === "closed"
  if (drop) removed = true
  if (startup !== "done") {
    claim = false
    registrations++
    startup = "done"
  }
  register()
  if (closed && b !== "closed") staleBinding = true
  if (owner !== generation || !live) staleWrite = true
}

export function connectOnlyNotice() {
  // A connect-only notice yields to startup, then ignores an unchanged identity.
  if (!live || claim || registrations > 0) return
  startup = "done"
  registrations++
  register()
}

export function shutdown() {
  if (!live) return
  generation++
  live = false
}

export const oneInitialRegistration = () => registrations <= 1 && (startup !== "done" || registrations === 1)
export const promotionSurvivesRefresh = () => !promoted || removed || a === "active"
export const retiredNameIsInactive = () => !removed || (a === "gone" && b !== "active" && b !== "stub")
export const replaySurvivesRefresh = () => !replay || b === "closed" || removed || b === "active"
export const noObsoleteWrites = () => !staleWrite && !staleBinding
