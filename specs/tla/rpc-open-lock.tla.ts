// One host, one durable session id. A client's open_session takes the id's retirement lock. Another open of the same id
// (a reconnecting client, or the successor's own restore) comes meanwhile.
// "shipped" is v2026.12.27-15 (senpi#10023): the first open keeps the lock until it has answered.
// "fixed" keeps it until the session is loaded. A later open then only ever waits for the load it needs itself.
type Design = "shipped" | "fixed"
const design: Design = "fixed"

type Open = "none" | "loading" | "loaded" | "answered"
type Later = "none" | "waiting" | "attached" | "refused"
let first: Open = "none"
let clientHere = true
let later: Later = "none"
let refusedWhileLoaded = false
let refusedForGoneClient = false

const lockHeld = () => first === "loading" || (design === "shipped" && first === "loaded")

/** takeOpenTurn(): admitRetirement() took the lock file. */
export function firstOpenTakesLock() {
  if (first !== "none" || !clientHere) return
  first = "loading"
}

/** registry.openSession(): the session is in memory. Its extensions may start for a long time yet. */
export function sessionLoads() {
  if (first !== "loading") return
  first = "loaded"
}

/** open(): replied. */
export function firstOpenAnswers() {
  if (first !== "loaded") return
  first = "answered"
}

/** The client's socket closes (its own 120 s limit). The open goes on in both designs. */
export function clientLeaves() {
  if (!clientHere || first === "none") return
  clientHere = false
}

/** A second open of the same id: behind the lock it waits, a loaded session is joined. */
export function laterOpenArrives() {
  if (later !== "none" || first === "none") return
  later = lockHeld() ? "waiting" : "attached"
}

/** The lock is free, so the session is loaded: the later open joins it. */
export function laterOpenJoins() {
  if (later !== "waiting" || lockHeld()) return
  later = "attached"
}

/** The timer of queueOpen(), which runs only while another open holds the lock. */
export function laterOpenTimesOut() {
  if (later !== "waiting" || !lockHeld()) return
  later = "refused"
  if (first === "loaded") refusedWhileLoaded = true
  if (first === "loaded" && !clientHere) refusedForGoneClient = true
}

/** A session this host already runs is never refused to a client. */
export const loadedSessionIsReachable = () => !refusedWhileLoaded
/** An answer nobody waits for any more never refuses another open. */
export const goneClientBlocksNobody = () => !refusedForGoneClient
