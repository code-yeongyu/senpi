// How a native terminal on macOS and Linux ends its output (senpi#10005): ReaderThread in crates/senpi-pty. The shell
// writes its last text and ends. A program it left may hold the output open, silent or writing, for as long as it runs.
// A read thread delivers what arrives. The session waits for the end of the output, but only for a bounded time. A wait
// without an end is a deadlock beside a silent program, so the graph is checked for deadlock.
type Kind = "silent" | "writing" | "ends"

let shell = "running"
let program = "none"
let kind = "silent"
// Text in the terminal that is not delivered yet.
let shellText = "none"
let programText = false
let shellTextDelivered = false
let open = true
let graceOver = false
let exit = "none"
let lateChunk = false

export function leaveProgram(how: Kind) {
  if (shell !== "running" || program !== "none") return
  program = "holding"
  kind = how
}

export function shellWritesAndEnds() {
  if (shell !== "running") return
  shellText = "waiting"
  shell = "ended"
}

export function programWrites() {
  if (program !== "holding" || kind !== "writing" || programText) return
  programText = true
}

export function programEnds() {
  if (program !== "holding" || kind !== "ends") return
  program = "ended"
}

// The thread reads in order, so the shell's text comes before what the program writes later.
export function deliver() {
  if (shellText !== "waiting" && !programText) return
  if (shellText === "waiting") {
    shellText = "read"
    if (open) shellTextDelivered = true
    return
  }
  programText = false
  if (open && exit !== "none") lateChunk = true
}

// The output stood still, or a program went on writing for the longest wait. Text of the shell that is waiting to be
// read is read within the grace.
export function graceEnds() {
  if (shell !== "ended" || program !== "holding" || shellText === "waiting" || exit !== "none" || graceOver) return
  graceOver = true
}

export function report() {
  if (shell !== "ended" || exit !== "none") return
  const outputEnded = program !== "holding" && shellText !== "waiting" && !programText
  if (!outputEnded && !graceOver) return
  open = false
  exit = "reported"
}

// Keeps a reported exit from counting as a deadlock.
export function settled() {
  if (exit !== "reported") return
  exit = "reported"
}

export const shellTextIsNeverLost = () => exit !== "reported" || shellTextDelivered
export const nothingArrivesAfterTheExit = () => !lateChunk
export const theOtherProgramKeepsRunning = () => program !== "ended" || kind === "ends"
