// One plain command on Windows (senpi#9952): runInWindowsJob in packages/machine-ops. The session starts the command in a
// job. When Windows refuses the job, or nothing on the machine can hold one, it starts the command once more without.
// The command reads its text from stdin, and starts one program that stays.
type Hold = "job" | "refused"

let attempt = "first"
let ownership = "undecided"
let command = "starting"
let program = "none"
// Which start of the command got the text and the end of stdin.
let input = "unsent"
let caller = "waiting"
let killSent = false
let result = "none"

const started = () => ownership !== "undecided"

// A stop before this ends the supervisor, and the command is not started a second time.
export function decide(hold: Hold) {
  if (started()) return
  if (killSent) return
  if (hold === "refused") {
    attempt = "second"
    ownership = "none"
  } else {
    ownership = "job"
  }
  command = "reading"
}

// Only when the start is decided: an earlier write goes to a process that is replaced.
export function sendInput() {
  if (input !== "unsent" || result !== "none") return
  if (!started()) return
  input = attempt
}

export function commandRuns() {
  if (command !== "reading" || input !== attempt) return
  command = "running"
  program = "running"
}

export function commandExits() {
  if (command !== "running") return
  command = "ended"
}

// The user aborts, or the time is over: the kill goes out in the same step. With a job the whole job ends; without one
// the host's own tree kill is what is left.
export function giveUp() {
  if (caller !== "waiting" || result !== "none") return
  caller = "gaveUp"
  killSent = true
  command = "ended"
  if (program === "running") program = "ended"
}

export function report() {
  if (result !== "none") return
  if (command !== "ended") return
  result = caller === "gaveUp" ? "stopped" : "exited"
}

// The command waits for a text that went to another start of it.
export const inputReachesTheCommandThatRuns = () => input === "unsent" || input === attempt
export const stoppedLeavesNoProgram = () => result !== "stopped" || program !== "running"
export const nothingStartsAfterAStop = () => caller !== "gaveUp" || command === "ended"
// What a command that ended by itself left in the background keeps running, as in every shell.
export const backgroundStays = () => program !== "ended" || caller === "gaveUp"
