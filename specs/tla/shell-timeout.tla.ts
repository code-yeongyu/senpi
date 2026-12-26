// senpi-timeout on Windows: spawn the shell suspended, put it in a kill-on-close job, resume it, then wait for its exit
// or the deadline. Children inherit the job of the process that starts them, at the moment they start.
type Start = "ok" | "refused"

let step = "idle"
let shell = "none"
let shellInJob = false
let descendant = "none"
let descendantInJob = false
let ran = false
let result = "none"

export function spawnSuspended() {
  if (step !== "idle") return
  shell = "suspended"
  step = "spawned"
}

// A refused assignment kills the suspended shell, which has not run an instruction.
export function assign(outcome: Start) {
  if (step !== "spawned") return
  if (outcome === "refused") {
    shell = "dead"
    result = "internalFailure"
    step = "done"
    return
  }
  shellInJob = true
  step = "assigned"
}

export function resume() {
  if (step !== "assigned") return
  shell = "running"
  ran = true
  step = "waiting"
}

export function startDescendant() {
  if (shell !== "running" || descendant !== "none") return
  descendant = "running"
  descendantInJob = shellInJob
}

export function shellExits() {
  if (shell !== "running") return
  shell = "exited"
}

// Closing the job on the way out ends whatever the command left in it.
export function reportStatus() {
  if (step !== "waiting" || shell !== "exited") return
  if (descendantInJob) descendant = "dead"
  result = "commandStatus"
  step = "done"
}

export function deadlinePasses() {
  if (step !== "waiting") return
  if (shellInJob && shell === "running") shell = "dead"
  if (descendantInJob) descendant = "dead"
  result = "timedOut"
  step = "done"
}

const nothingRuns = () => shell !== "running" && shell !== "suspended" && descendant !== "running"
export const noDescendantOutlivesDeadline = () => result !== "timedOut" || nothingRuns()
export const failedStartRanNothing = () => result !== "internalFailure" || (!ran && nothingRuns())
export const statusNeedsAnExit = () => result !== "commandStatus" || (shell === "exited" && nothingRuns())
