// senpi#9528: one accepted message and the run that answers it, over a compaction that pauses the run, a response the
// engine recovers from, a planned drain, SIGTERM, SIGKILL, a person's stop and the reopen. "Disk" is what the session
// file holds; everything else ends with the process. At most three cuts; one process at a time.
type Phase =
  | "admitting" | "running" | "answered" | "pausing" | "pausedOpen" | "compacting" | "committed" | "resumeHeld"
  | "retrying" | "stopping" | "stopped" | "terminating" | "terminated" | "idle" | "down"
let phase: Phase = "running"

// Disk: the newest `session-lifecycle` record, the transcript's last entry, the `session-hold` and notice ledgers.
let runActive = true
let interrupted = false
let compacting = false
let tail: "input" | "work" | "paused" | "aborted" | "failed" | "overflowed" | "truncated" | "answer" = "input"
let drainHold = false
let stopHold = false
let resumeNotice = false
// The queued `work-custody` of a continuation: a reopen that finds the run not cut sends it again.
let queued = false
// What the budget of a continued run reads from the transcript: work since the last continuation.
let progressed = true

// This process: a person ended the run here, whatever still settles.
let endedByPerson = false
// Told to whoever asked for the drain: the holds are written.
let drainAcked = false

// Observations.
let personStopped = false
let continuedAfterStop = false
let continuedAfterAnswer = false
let answers = 0
let notice = false
// The engine compacts to ask a truncated answer again: until that run starts, the answer is not the last word.
let asksAgain = false
let cuts = 0
let continuations = 0
let triesWithoutWork = 0
let plannedCutHeld = false

const live = () => phase !== "down" && phase !== "idle"
const signalled = () => phase === "terminating" || phase === "terminated"

// LifecycleLedger.startRun
function startRun() {
  if (endedByPerson) continuedAfterStop = true
  interrupted = false
  compacting = false
  runActive = true
  queued = false
  asksAgain = false
  tail = "input"
  phase = "running"
}

// A continuation is sent. Its run starts only once other session work, extensions and the provider admitted it.
function admit() {
  queued = true
  phase = "admitting"
}

export function admitted() {
  if (phase !== "admitting") return
  if (endedByPerson) {
    phase = "idle"
    return
  }
  // The message that starts the run is written; the run's own record says from here on whether it is owed.
  resumeNotice = false
  startRun()
}

// A run that ends with nothing to go on with, which the person sees: a stall or a reported failure.
function endVisibly() {
  runActive = false
  interrupted = false
  compacting = false
  notice = true
  phase = "idle"
}

export function work() {
  if (phase !== "running") return
  tail = "work"
  progressed = true
  triesWithoutWork = 0
}

// The answer can also land after a SIGTERM was marked, before the abort reaches the agent loop.
export function answer() {
  if (phase !== "running" && phase !== "terminating") return
  tail = "answer"
  answers++
  phase = phase === "running" ? "answered" : "terminated"
}

// SessionLifecycleController.idle
export function settle() {
  if (phase !== "answered") return
  runActive = false
  phase = "idle"
}

// ctx.compact({ continuesRun: true }): the paused run is recorded as cut before its request is aborted.
export function pause() {
  if (phase !== "running") return
  interrupted = true
  compacting = true
  phase = "pausing"
}

export function pauseWritten() {
  if (phase !== "pausing") return
  tail = "paused"
  phase = "pausedOpen"
}

export function pauseSettled() {
  if (phase !== "pausedOpen") return
  runActive = false
  phase = "compacting"
}

// The summary is written; `session_compact` handlers still run.
export function compacted() {
  if (phase !== "compacting") return
  phase = "committed"
}

// onComplete sends the resume: it starts the next run, a hold keeps it as a notice and the run stays recorded as cut, or
// it is refused (_settleCompactedRun). A person who ended the run meanwhile gets onError instead.
export function resumeSent(refused: boolean) {
  if (phase !== "committed") return
  if (endedByPerson) {
    phase = "idle"
    return
  }
  if (drainHold || stopHold) {
    resumeNotice = true
    phase = "resumeHeld"
  } else if (refused) endVisibly()
  else admit()
}

export function compactionFailed() {
  if (phase !== "compacting") return
  endVisibly()
}

// The response ended without an answer. A context that did not fit and an answer the output limit cut are compacted for
// and asked again; any other failure waits to be retried.
export function responseFails(how: "failed" | "overflowed" | "truncated") {
  if (phase !== "running") return
  tail = how
  phase = "retrying"
}

// _executeCompaction({ willRetry }), a moment after the response was written.
export function compactForRetry() {
  if (phase !== "retrying" || (tail !== "overflowed" && tail !== "truncated")) return
  interrupted = true
  compacting = true
  asksAgain = tail === "truncated"
}

export function retry() {
  if (phase !== "retrying") return
  startRun()
}

export function giveUp() {
  if (phase !== "retrying") return
  endVisibly()
}

// holdDrainedTurns
export function drain() {
  if (phase === "down" || drainHold) return
  drainHold = true
}

// drainHost answers once the generation wrote its holds.
export function acknowledge() {
  if (phase === "down" || !drainHold) return
  drainAcked = true
}

// AgentSession.stop stamps a hold; AgentSession.abort does not. Both first record that the run is over, also when a
// signal came first, and take back a resume the drain had held or that is still being admitted.
export function personStop(stamps: boolean) {
  if (!live() || phase === "answered" || endedByPerson) return
  personStopped = true
  endedByPerson = true
  if (stamps) stopHold = true
  runActive = false
  interrupted = false
  compacting = false
  resumeNotice = false
  queued = false
  asksAgain = false
  if (signalled()) return
  if (phase === "admitting" || phase === "committed") return
  phase = phase === "running" || phase === "pausing" ? "stopping" : "idle"
}

export function stopWritten() {
  if (phase !== "stopping") return
  tail = "aborted"
  phase = "stopped"
}

export function stopSettled() {
  if (phase !== "stopped") return
  phase = "idle"
}

// abortForHostShutdown: the cut is recorded before the abort, and never over a person's stop.
export function sigterm() {
  if (!live() || signalled() || phase === "answered" || cuts === 3) return
  cuts++
  if (!endedByPerson) interrupted = true
  phase = phase === "running" || phase === "pausing" || phase === "stopping" ? "terminating" : "terminated"
}

export function sigtermAborted() {
  if (phase !== "terminating") return
  tail = "aborted"
  phase = "terminated"
}

export function sigtermExit() {
  if (phase !== "terminated") return
  runActive = false
  phase = "down"
}

// A drained host closes a session with nothing running, a held resume included. Its abort is no person's stop.
export function hostCloses() {
  if (phase !== "resumeHeld" || cuts === 3) return
  cuts++
  phase = "down"
}

// Also a second SIGTERM, which exits at once.
export function sigkill() {
  if (phase === "down") return
  if (!signalled()) {
    if (cuts === 3) return
    cuts++
  }
  phase = "down"
}

// LifecycleLedger's restore, then restartRelease.
export function reopen() {
  if (phase !== "down") return
  endedByPerson = false
  if (interrupted) notice = false
  const answered = tail === "answer" || (tail === "truncated" && !compacting)
  const ended = answered || tail === "aborted" || tail === "paused"
  const cut = !answered && (interrupted || (runActive && !ended))
  // A response that failed by itself is not repeated (senpi#7449); one the engine compacts for is.
  const continues = cut && tail !== "failed"
  const planned = drainHold
  const acked = drainAcked
  drainHold = false
  drainAcked = false
  if (planned && !stopHold && ((continues && progressed) || (!cut && resumeNotice))) {
    if (personStopped) continuedAfterStop = true
    if (answers > 0) continuedAfterAnswer = true
    continuations++
    triesWithoutWork++
    progressed = false
    admit()
    return
  }
  if (!cut && queued) {
    if (personStopped) continuedAfterStop = true
    if (answers > 0) continuedAfterAnswer = true
    admit()
    return
  }
  if (cut) notice = true
  if (continues && acked && progressed && !stopHold) plannedCutHeld = true
  phase = "idle"
}

export const answeredOnce = () => answers <= 1 && !continuedAfterAnswer
export const stoppedStaysStopped = () => !continuedAfterStop
export const answerOrNotice = () =>
  phase !== "idle" || answers > 0 || personStopped || notice || (tail === "truncated" && !asksAgain)
export const continuedOncePerCut = () => continuations <= cuts
export const noLoopWithoutWork = () => triesWithoutWork <= 1
export const acknowledgedDrainContinues = () => !plannedCutHeld
