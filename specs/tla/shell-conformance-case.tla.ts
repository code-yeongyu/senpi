// One shell conformance case and the two faults senpi#9394 found in its helper: a cleanup error replaced the case's
// first error, and a failed case ended only its shell, leaving the shell's child running.
type Outcome = "ok" | "failed"

let phase = "idle"
let shell = "none"
let child = "none"
let first = "none"
let errors = 0
let ending = "pending"
let directory = "present"
let verdict = "none"

function fail(error: string) {
  errors++
  if (first === "none") first = error
}

export function start() {
  if (phase !== "idle") return
  shell = "running"
  phase = "running"
}

export function startChild() {
  if (phase !== "running" || child !== "none") return
  child = "running"
}

// Nothing ties a Windows child to the shell that started it.
export function shellExits() {
  if (phase !== "running" || shell !== "running") return
  shell = "exited"
}

export function caseFails() {
  if (phase !== "running") return
  fail("case")
  phase = "ending"
}

export function casePasses() {
  if (phase !== "running" || shell !== "exited") return
  phase = "removing"
}

export function endTree(outcome: Outcome) {
  if (phase !== "ending") return
  if (outcome === "ok") {
    child = child === "running" ? "dead" : child
    shell = shell === "running" ? "dead" : shell
    ending = "ended"
  } else {
    fail("ending")
    ending = "failed"
  }
  phase = "removing"
}

// A running child keeps the case directory busy.
export function removeDirectory(outcome: Outcome) {
  if (phase !== "removing") return
  const left = outcome === "failed" || child === "running"
  directory = left ? "left" : "removed"
  if (left) fail("directory")
  phase = "reporting"
}

export function report() {
  if (phase !== "reporting") return
  verdict = errors === 0 ? "passed" : first
  phase = "done"
}

const done = () => phase === "done"
export const firstErrorIsReported = () =>
  !done() || (errors === 0 ? verdict === "passed" && directory === "removed" : verdict === first)
export const failedCaseEndsItsTree = () =>
  !done() || first !== "case" || ending === "failed" || (shell !== "running" && child !== "running")
