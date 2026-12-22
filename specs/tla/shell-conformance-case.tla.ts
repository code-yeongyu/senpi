// One case of the bundled shell conformance suite: start the shell, watch its process tree, then end the case. The
// first failure is the verdict: a later one, from ending the processes or removing the directory, is added to it.
type Outcome = "ok" | "failed"
type Seen = "expected" | "missing" | "failed"

const DEADLINE = 3

let phase = "idle"
let shell = "none"
let child = "none"
let clock = 0
let listings = 0
let first = "none"
let ending = "pending"
let directory = "present"
let cleanupError = false
let verdict = "none"
let reportedListings = 0

function fail(error: string) {
  first = error
  phase = "failed"
}

export function start() {
  if (phase !== "idle") return
  shell = "running"
  phase = "running"
}

export function startChild() {
  if (phase !== "running" || shell !== "running" || child !== "none") return
  child = "running"
}

// A listing takes one or two units and is cut off at the deadline.
export function list(units: 1 | 2, seen: Seen) {
  if (phase !== "running" || clock >= DEADLINE) return
  clock = clock + units > DEADLINE ? DEADLINE : clock + units
  listings++
  if (seen === "failed") fail("listing")
}

export function deadlinePasses() {
  if (phase !== "running") return
  clock = DEADLINE
  fail("deadline")
}

// Nothing ties a Windows child to the shell that started it: it stays when the shell goes.
export function shellExits() {
  if (phase !== "running" || shell !== "running") return
  shell = "exited"
}

export function judge(outcome: Outcome) {
  if (phase !== "running" || shell !== "exited") return
  if (outcome === "failed") fail("mismatch")
  else phase = "removing"
}

export function endTree(outcome: Outcome) {
  if (phase !== "failed" || ending !== "pending") return
  if (outcome === "ok") {
    child = "dead"
    ending = "ended"
  } else {
    cleanupError = true
    ending = "failed"
  }
  if (shell === "running") shell = "dead"
  phase = directory === "present" ? "removing" : "reporting"
}

// A running child keeps the case directory busy.
export function removeDirectory(outcome: Outcome) {
  if (phase !== "removing" || (outcome === "ok" && child === "running")) return
  phase = "reporting"
  directory = outcome === "ok" ? "removed" : "left"
  if (outcome === "ok") return
  if (first === "none") fail("directory")
  else cleanupError = true
}

export function report() {
  if (phase !== "reporting") return
  verdict = first === "none" ? "passed" : first
  reportedListings = listings
  phase = "done"
}

const done = () => phase === "done"
export const firstErrorIsReported = () => !done() || first === "none" || verdict === first
export const cleanupErrorNeverPasses = () => !done() || !(cleanupError || directory === "left") || verdict !== "passed"
export const failedCaseEndsItsTree = () => !done() || first === "none" || ending === "failed" || (shell !== "running" && child !== "running")
export const failureNamesEveryListing = () => !done() || first === "none" || reportedListings === listings
export const waitEndsAtTheDeadline = () => clock <= DEADLINE
