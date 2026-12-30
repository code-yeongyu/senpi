// senpi#9979: /resume takes back a session S held by a multi-session host H.
// Bounded: one target session S, one other session O, one racing terminal T2, one client
// message C, one host crash, one release attempt. T claims first (#5988), verifies the host
// socket/session, attaches, sends release_session { reason: "takeover", interrupt: true,
// force: true, expectSessionId }, waits for the holder record to disappear, retakes, switches,
// and restores the handed-back queued text once.
//
// Host boundary: the host's release_session commit (close admission, abort the turn, take
// queued text, seal and remove the host's ownership, reply) is one atomic step here. A host
// crash inside that command's own critical section after it clears a queued message and before
// it answers is outside this client model; crash before the commit or after the reply is not.
type Phase =
  | "idle"
  | "claimed"
  | "choosing"
  | "attaching"
  | "releasing"
  | "waiting"
  | "switching"
  | "resumed"
  | "refused"
  | "cancelled"

type Claim = "none" | "t" | "t2"
type HostState = "alive" | "crashed"
type MessageState = "none" | "queued" | "turn" | "handed" | "restored" | "refused" | "returned" | "lost"

let phase: Phase = "idle"
let claim: Claim = "none"
let t2 = "idle" // idle | checking | refused | local
let host: HostState = "alive"
let hostOwns = true // H is the writer of S
let hostHolder = true // H's holder record for S is present
let admission = "open" // H accepts new input for S
let turn = "idle" // idle | running
let attached = false // T attached to S on H
let holderWait = "none" // none | gone
let tLocal = false // T is the local writer of S
let t2Local = false // T2 became the local writer of S
let otherAlive = true // O (another session of H) is still alive
let hostSignalled = false // T signalled the host process (must never happen)
let hostRan = 0 // times C's message ran on H
let givenBack = 0 // times C's message was put into T's editor
let message: MessageState = "none"
let finished = false

const active = () =>
  phase === "claimed" ||
  phase === "choosing" ||
  phase === "attaching" ||
  phase === "releasing" ||
  phase === "waiting" ||
  phase === "switching"

const settled = () => phase === "resumed" || phase === "refused" || phase === "cancelled"

// T starts /resume: it claims the session first (#5988). If T2 owns the claim, T refuses.
export function tClaim() {
  if (phase !== "idle") return
  if (claim !== "none") {
    phase = "refused"
    return
  }
  claim = "t"
  phase = "claimed"
}

// T2 races for the same session before T is settled.
export function t2Attempt() {
  if (t2 !== "idle" || settled()) return
  if (claim !== "none") {
    t2 = "refused"
    return
  }
  claim = "t2"
  t2 = "checking"
}

// T2's admission checks the holder records: a host-held or locally-held session refuses T2.
export function t2Admit() {
  if (t2 !== "checking") return
  if (hostOwns || hostHolder || tLocal) {
    claim = "none"
    t2 = "refused"
    return
  }
  claim = "none"
  t2Local = true
  t2 = "local"
}

// T probes the host socket and the live session. An unreachable or crashed host refuses.
export function tProbe() {
  if (phase !== "claimed") return
  if (host !== "alive" || !hostOwns || !hostHolder) {
    phase = "refused"
    claim = "none"
    return
  }
  phase = "choosing"
}

export function tCancel() {
  if (phase !== "choosing") return
  phase = "cancelled"
  claim = "none"
}

// The person chooses "End it there and resume here"; attach_session succeeds or the refusal stands.
export function tChooseEnd() {
  if (phase !== "choosing") return
  if (host !== "alive" || !hostOwns || admission !== "open") {
    phase = "refused"
    claim = "none"
    return
  }
  attached = true
  phase = "attaching"
}

// T sends release_session { reason: "takeover", interrupt: true, force: true, expectSessionId }.
export function tSendRelease() {
  if (phase !== "attaching" || !attached) return
  if (host !== "alive" || !hostOwns) {
    phase = "refused"
    claim = "none"
    return
  }
  phase = "releasing"
}

// H refuses the release before changing anything (busy, attached, unknown, mismatch, draining).
export function hostRefuseRelease() {
  if (phase !== "releasing" || host !== "alive" || !hostOwns) return
  phase = "refused"
  claim = "none"
}

// H's release commit: close admission, abort a running turn, hand queued text to T, seal S and
// answer; hostDropHolder later clears H's holder record.
export function hostRelease() {
  if (phase !== "releasing" || host !== "alive" || !hostOwns) return
  admission = "closed"
  if (turn === "running") turn = "idle"
  if (message === "queued") message = "handed"
  hostOwns = false
  phase = "waiting"
}

// H removes its holder record for S (runtime disposed, path reservation released).
export function hostDropHolder() {
  if (phase !== "waiting" || host !== "alive" || !hostHolder) return
  hostHolder = false
}

// A request or the holder wait times out; T never switches on an unknown outcome.
export function tTimeout() {
  if (phase !== "attaching" && phase !== "releasing" && phase !== "waiting") return
  if (phase === "waiting" && !hostHolder) return
  if (message === "handed") message = "returned"
  phase = "refused"
  claim = "none"
}

// A second terminal cannot claim while T owns the claim; on a host that owns S it also refuses.
export function hostCrashes() {
  if (host !== "alive") return
  host = "crashed"
}

// An existing turn on H (not C's message) may be running when T arrives.
export function startHostTurn() {
  if (turn !== "idle" || host !== "alive" || !hostOwns) return
  turn = "running"
}

// C sends one message during the take-back. Only an open admission accepts it; after admission
// closes (or the host is gone) the send is refused, so the sender keeps it.
export function cSend() {
  if (message !== "none") return
  if (host !== "alive" || admission !== "open") {
    message = "refused"
    return
  }
  if (!hostOwns) {
    // Admission was not closed with the release: the message was accepted but no writer remains.
    message = "lost"
    return
  }
  if (turn === "running") {
    message = "queued"
    return
  }
  turn = "running"
  message = "turn"
  hostRan++
}

// T waits until the holder record is gone, then retakes the claim (#5988) and may switch.
// A holder record that is still there blocks the switch; a crashed host with the record left
// reaches tTimeout above.
export function tRetake() {
  if (phase !== "waiting" || hostHolder) return
  if (claim !== "t") return
  holderWait = "gone"
  phase = "switching"
}

// T switches onto S. It must have waited for the holder record and keeps the claim until the new
// local holder record is published. Any handed-back queued text is put into T's editor once here; the person sends it.
export function tSwitch() {
  if (phase !== "switching" || claim !== "t") return
  tLocal = true
  claim = "none"
  phase = "resumed"
  if (message === "handed") {
    message = "restored"
    givenBack++
  }
}

// An extension cancels the switch; handed-back text is shown to the user, never dropped.
export function tSwitchCancelled() {
  if (phase !== "switching") return
  if (message === "handed") message = "returned"
  phase = "cancelled"
  claim = "none"
}

// Terminal states keep one self-loop action so the deadlock check treats them as settled.
export function settle() {
  if (!settled()) return
  finished = true
}

export const neverTwoWriters = () =>
  (host === "alive" && hostOwns ? 1 : 0) + (tLocal ? 1 : 0) + (t2Local ? 1 : 0) <= 1

export const otherSessionsSurvive = () => otherAlive

export const neverSignalsHost = () => !hostSignalled

export const holderGoneBeforeSwitch = () => !tLocal || (!hostHolder && holderWait === "gone")

export const claimOwnedOrReleased = () => (active() ? claim === "t" : claim !== "t") && (!tLocal || claim === "none")

export const acceptedMessageOnce = () =>
  hostRan <= 1 &&
  givenBack <= 1 &&
  hostRan + givenBack <= 1 &&
  message !== "lost" &&
  (message !== "restored" || (givenBack === 1 && hostRan === 0)) &&
  (message !== "turn" || (hostRan === 1 && givenBack === 0)) &&
  (message !== "queued" || (hostRan === 0 && givenBack === 0)) &&
  (message !== "handed" || (hostRan === 0 && givenBack === 0)) &&
  (message !== "refused" || (hostRan === 0 && givenBack === 0))

export const noHandedTextLeftOnResume = () => phase !== "resumed" || (message !== "handed" && message !== "queued")

export const settledMeansTerminal = () => !finished || settled()
