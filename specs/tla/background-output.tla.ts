// When a command is answered while a program it left with `&` holds its output pipe and prints (senpi#10202):
// packages/machine-ops/src/process/wait-child.ts, and packages/pty/src/pipe-fallback.ts on Windows.
//
// What the command itself wrote is in the pipe when it exits. Output that arrives after the exit extends the wait, because
// a slow writer must not be cut off, but only up to a bound. The pipe is then read on and thrown away: closing it would end
// the program at its next line. Whoever cleans up later must still find the program.
let command = "running"
let own = "unread"
let quiet = 0
let sinceExit = 0
let answered = false
let pipe = "open"
let program = "running"
let programHurt = false
let tracked = true
let cleaned = false

export function commandExits() {
  if (command !== "running") return
  command = "exited"
}

export function pipeIsRead() {
  if (pipe !== "open" || own !== "unread" || command !== "exited") return
  own = "read"
}

// A line of the background program starts the quiet time anew, up to the bound.
export function programPrints() {
  if (program !== "running" || command !== "exited") return
  if (pipe === "closed") {
    programHurt = true
    return
  }
  if (!answered && sinceExit < 3) quiet = 0
}

export function timePasses() {
  if (command !== "exited" || answered) return
  if (quiet >= 1) return
  quiet = quiet + 1
  sinceExit = sinceExit + 1
}

// The turn of the event loop before the answer reads what is in the pipe.
export function answer() {
  if (command !== "exited" || answered || quiet < 1) return
  own = "read"
  answered = true
}

export function programEnds() {
  if (program !== "running" || !answered) return
  program = "ended"
  tracked = false
}

export function cleanUp() {
  if (!answered || cleaned) return
  cleaned = true
  if (tracked) program = "ended"
}

export const answerHoldsTheOwnOutput = () => !answered || own === "read"
export const answerHasABound = () => sinceExit <= 4
export const programCanGoOnPrinting = () => !programHurt
export const cleanUpFindsTheProgram = () => !cleaned || program === "ended"
