// Host-call queue (host-calls-server.ts): one job sends c1 (active, its handler ignores the
// abort) and c2 (queued behind it). endJob must answer c2 at once; the old transition only
// aborted signals, so c2 waited for c1 to settle (or for the child generation to exit).
type Slot = "none" | "c1" | "c2"

let submitted1 = false
let submitted2 = false
let active: Slot = "none"
let waiting = false
let started2 = false
let running1 = false
let running2 = false
let answered1 = false
let answered2 = false
let ended = false
let refused2 = false

export function submitFirst() {
  if (submitted1 || ended) return
  submitted1 = true
  active = "c1"
  running1 = true
}

export function submitSecond() {
  if (submitted2 || !submitted1 || !running1 || ended) return
  submitted2 = true
  waiting = true
}

function answerQueued() {
  if (!waiting) return
  waiting = false
  refused2 = true
  answered2 = true
}

export function endJob() {
  if (!submitted1 || ended) return
  ended = true
  // Aborts the running call; its handler ignores the abort.
  answerQueued()
}

export function settleFirst() {
  if (!running1) return
  running1 = false
  if (active === "c1") active = "none"
  answered1 = true
  if (waiting) {
    waiting = false
    if (ended) {
      // The promoted call sees its aborted signal: refuse its args and answer without running.
      refused2 = true
      answered2 = true
    } else {
      active = "c2"
      started2 = true
      running2 = true
    }
  }
}

export function settleSecond() {
  if (!running2) return
  running2 = false
  active = "none"
  answered2 = true
}

export const endedLeavesNoWaitingCall = () => !ended || !waiting
export const answeredOnce = () => answered2 === (refused2 || (started2 && !running2))
export const refusedCallNeverRuns = () => !refused2 || (!started2 && !running2)
