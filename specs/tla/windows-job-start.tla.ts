// How often the command of an owned pipe-fallback session on Windows runs (senpi#9474). senpi starts a supervisor and
// sends it the command; the supervisor starts the shell inside its job and reports over a pipe. When the supervisor
// cannot do its work, senpi may start the shell directly, but only when it knows that no shell ran.
//
// senpi's view and the supervisor's are separate. The supervisor writes its reports into the pipe in order, and they can
// still be unread when senpi notices that the process is gone. senpi reads on for a short while; what is unread after that
// is lost, always from the end of the queue.
type Report = "supervisorError" | "launchError" | "started" | "lateError" | "exit"
type Step = "starting" | "reading" | "preparing" | "launching" | "announcing" | "watching" | "counting" | "gone"

// The supervisor's side.
let step: Step = "starting"
let runs = 0
let pipe: Report[] = []
let countFailed = false

// senpi's side: what it did, and what it has read or noticed so far.
let connected = false
let messageSent = false
let processGone = false
let pipeEnded = false
let sawSupervisorError = false
let sawLaunchError = false
let sawLateError = false
let sawStarted = false
let stopped = false
let outcome = "none"

function report(what: Report) {
  pipe = [...pipe, what]
}

function startDirectly() {
  outcome = "direct"
  runs++
}

// Taken once the process is gone and its pipe was read to the end, or as far as time allowed.
function decide() {
  if (outcome !== "none" || !processGone || !pipeEnded) return
  if (stopped) outcome = "stopped"
  else if (sawLaunchError) outcome = "couldNotStart"
  else if (sawLateError) outcome = "mayHaveStarted"
  else if (sawStarted) outcome = "ended"
  else if (sawSupervisorError || !messageSent) startDirectly()
  else outcome = "mayHaveStarted"
}

export function supervisorCannotStart() {
  if (step !== "starting" || outcome !== "none" || stopped) return
  step = "gone"
  startDirectly()
}

export function supervisorConnects() {
  if (step !== "starting") return
  step = "reading"
  connected = true
}

export function senpiSendsCommand() {
  if (!connected || messageSent || processGone || outcome !== "none") return
  messageSent = true
}

export function supervisorReadsCommand() {
  if (step !== "reading" || !messageSent) return
  step = "preparing"
}

// Everything up to the moment before the shell is created: opening senpi's process, creating and joining the job.
export function preparationEnds(ok: boolean) {
  if (step !== "preparing") return
  if (ok) {
    step = "launching"
    return
  }
  report("supervisorError")
  step = "gone"
}

export function supervisorLaunchesShell(ok: boolean) {
  if (step !== "launching") return
  if (ok) {
    runs++
    step = "announcing"
    return
  }
  report("launchError")
  step = "gone"
}

// The shell already runs here. A failure ends the supervisor and, with its job, the shell.
export function supervisorAnnouncesShell(ok: boolean) {
  if (step !== "announcing") return
  if (ok) {
    report("started")
    step = "watching"
    return
  }
  report("lateError")
  step = "gone"
}

export function supervisorLosesShell() {
  if (step !== "watching") return
  report("lateError")
  step = "gone"
}

export function shellExits() {
  if (step !== "watching") return
  report("exit")
  step = "counting"
}

// Whether programs are left in the job. When they cannot be counted, the supervisor says so and carries on.
export function supervisorCannotCount() {
  if (step !== "counting" || countFailed) return
  countFailed = true
  report("lateError")
}

export function jobIsEmpty() {
  if (step !== "counting") return
  step = "gone"
}

export function supervisorIsKilled() {
  if (step === "gone") return
  step = "gone"
}

export function senpiReadsReport() {
  if (pipe.length === 0 || pipeEnded || outcome !== "none") return
  const first = pipe[0]
  pipe = pipe.slice(1)
  if (first === "supervisorError") sawSupervisorError = true
  if (first === "launchError") sawLaunchError = true
  if (first === "lateError") sawLateError = true
  if (first === "started") sawStarted = true
  if (first === "exit") outcome = "exited"
}

export function senpiNoticesProcessGone() {
  if (step !== "gone" || processGone || outcome !== "none") return
  processGone = true
  // A supervisor that was never sent the command has no reports to wait for.
  if (!messageSent) pipeEnded = true
  decide()
}

export function senpiReadsEndOfPipe() {
  if (step !== "gone" || pipe.length !== 0 || !messageSent || pipeEnded || outcome !== "none") return
  pipeEnded = true
  decide()
}

export function readingTimeRunsOut() {
  if (!processGone || pipeEnded || outcome !== "none") return
  pipeEnded = true
  decide()
}

export function senpiStops() {
  if (stopped || outcome !== "none") return
  stopped = true
  step = "gone"
}

// Keeps a settled session from counting as a deadlock, so the deadlock check finds one whose senpi waits for nothing.
export function outcomeIsRead() {
  if (outcome === "none") return
  processGone = true
}

export const commandRunsAtMostOnce = () => runs < 2
export const everySessionSettles = () => !processGone || !pipeEnded || outcome !== "none"
export const startFailureMeansNothingRan = () => outcome !== "couldNotStart" || runs === 0
export const exitMeansItRan = () => outcome !== "exited" || runs === 1
