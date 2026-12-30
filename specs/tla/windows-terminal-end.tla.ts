// The end of one native terminal on Windows (senpi#9956): crates/senpi-pty. The shell starts one program. Closing the
// pseudo console only asks the programs attached to it to end. The console host stays while one of them runs, and the
// session reports its exit when the host closes the output.
// The shell runs before it is in the job, so a program it starts that early is outside until the sweep finds it.
type Flag = "yes" | "no"

let start = "spawned"
let shell = "running"
let program = "none"
let attached = "no"
let obeys = "no"
let inJob = false
let stopped = false
let console = "open"
let graceOver = false
let hung = false
let exit = "none"

export function assign() {
  if (start !== "spawned") return
  start = "assigned"
}

// Children of a member are members from their start, so only an earlier program is missing.
export function sweep() {
  if (start !== "assigned") return
  if (program === "running") inJob = true
  start = "owned"
}

export function startProgram(terminal: Flag, endsWhenAsked: Flag) {
  if (shell !== "running" || program !== "none") return
  program = "running"
  attached = terminal
  obeys = endsWhenAsked
  inJob = start !== "spawned"
}

export function programEnds() {
  if (program !== "running") return
  program = "ended"
}

export function shellExits() {
  if (shell !== "running") return
  shell = "ended"
}

// The caller has a session to stop once its start is complete.
export function stop() {
  if (start !== "owned" || shell !== "running") return
  stopped = true
  shell = "ended"
  if (inJob && program === "running") program = "ended"
}

export function closeConsole() {
  if (start !== "owned" || shell !== "ended" || console !== "open") return
  console = "closing"
  if (program === "running" && attached === "yes" && obeys === "yes") program = "ended"
}

const consoleHeld = () => program === "running" && attached === "yes"

export function hostEnds() {
  if (console !== "closing" || consoleHeld()) return
  console = "gone"
}

// The output stood still for the grace. A host that nobody holds has ended by then.
export function graceEnds() {
  if (console !== "closing" || !consoleHeld() || graceOver) return
  graceOver = true
  if (inJob) program = "ended"
}

export function waitsForever() {
  if (console !== "closing" || !consoleHeld() || !graceOver) return
  hung = true
}

export function report() {
  if (console !== "gone" || exit !== "none") return
  exit = "reported"
}

export const everyTerminalReports = () => !hung
export const reportedMeansNoConsoleHost = () => exit !== "reported" || console === "gone"
export const stopLeavesNoProgram = () => exit !== "reported" || !stopped || program !== "running"
// A program that let go of the console outlives a shell that exits by itself, as it did before.
export const detachedProgramStays = () => program !== "ended" || attached === "yes" || stopped || !graceOver
