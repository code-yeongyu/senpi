// What one command leaves with `&` in the bundled shell (senpi#10133): native/shell/overlay/background-work.patch, heard
// by packages/pty/runtime/windows-job-supervisor.mjs on Windows and packages/machine-ops elsewhere.
//
// Loops, subshells and tools run inside the shell's own process and end with it; a program is a process of its own. The
// shell first starts the programs that are on their way. When work inside it is left, it tells the status and stays.
// Otherwise it exits, and the exit is the answer. A stop and the end of senpi end the shell and everything it started:
// the job on Windows, the process group elsewhere.
type Kind = "inside" | "starting"

let script = "running"
let shell = "running"
let work = "none"
let told = false
let result = "none"
let senpi = "here"

const ended = () => work === "none" || work === "ended"

// Ends the shell with all it started.
function endAll() {
  shell = "gone"
  if (work !== "none") work = "ended"
}

export function scriptLeaves(kind: Kind) {
  if (shell !== "running" || script !== "running" || work !== "none") return
  work = kind
}

export function programStarts() {
  if (shell === "gone" || work !== "starting") return
  work = "program"
}

export function scriptEnds() {
  if (shell !== "running" || script !== "running") return
  script = "done"
}

export function shellDecides() {
  if (shell !== "running" || script !== "done") return
  if (work === "starting") return
  if (work === "inside") {
    told = true
    shell = "staying"
  } else {
    shell = "gone"
  }
}

export function workEnds() {
  if (work !== "inside" && work !== "program") return
  work = "ended"
}

export function shellLeaves() {
  if (shell !== "staying") return
  if (work === "inside") return
  shell = "gone"
}

export function statusHeard() {
  if (result !== "none" || !told) return
  result = "status"
}

export function exitSeen() {
  if (result !== "none" || shell !== "gone") return
  result = "status"
}

// The user aborts, or the time is over, before the command was answered.
export function stop() {
  if (result !== "none" || shell === "gone") return
  endAll()
  result = "stopped"
}

// A quit or a crash after the answer.
export function senpiEnds() {
  if (result === "none" || senpi === "gone") return
  senpi = "gone"
  endAll()
}

export const insideWorkHasItsShell = () => work !== "inside" || shell !== "gone"
export const programIsStartedBeforeTheShellLeaves = () => work !== "starting" || shell !== "gone"
// A shell that stays without a word would hold the command until its background work ends.
export const stayingShellHasAnswered = () => shell !== "staying" || told
export const answerNeedsTheScriptsEnd = () => result !== "status" || script === "done"
export const stopLeavesNothing = () => result !== "stopped" || (shell === "gone" && ended())
export const senpiLeavesNothing = () => senpi !== "gone" || (shell === "gone" && ended())
