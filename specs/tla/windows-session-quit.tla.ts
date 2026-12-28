// What is left of an owned pipe-fallback session on Windows once its senpi is gone (senpi#9480). A quit gives every
// handler 2 s together, then senpi exits, whether or not the session was stopped; a crash gives nothing.
//
// The supervisor connects to senpi, reads the start message, opens senpi's process, puts itself into a kill-on-close job
// and only then starts the shell. From there on it holds the job's only handle. It ends when senpi ends it, when it
// sees senpi gone, or when nothing but itself is left in the job. It can also be killed from outside at any step.
type Host = "running" | "quitting" | "gone"
type Step = "connecting" | "reading" | "opening" | "joining" | "launching" | "announcing" | "watching" | "gone"

let host: Host = "running"
let step: Step = "connecting"
let messageSent = false
// The process it opened by id: senpi, or a stranger that got the id after senpi was gone.
let opened = "none"
let inJob = false
let shell = "none"
let program = "none"
let exitReported = false
// senpi keeps its handle of the supervisor after the shell's exit was reported, for a later stop.
let handleHeld = true
let over = false
// For the invariants only: the supervisor called the job empty while a program still ran.
let leftoversCut = false

const supervisorLives = () => step !== "gone"

// Ends the supervisor. Its handles close with it; the job was created to end its members then.
function end() {
  step = "gone"
  if (shell === "running" && inJob) shell = "ended"
  if (program === "running" && inJob) program = "ended"
}

export function hostSendsStart() {
  if (host !== "running" || step !== "reading" || messageSent) return
  messageSent = true
}

export function supervisorConnects() {
  if (step !== "connecting") return
  if (host === "gone") end()
  else step = "reading"
}

// A message senpi already wrote can still be read after it is gone; without one the read fails.
export function supervisorReads() {
  if (step !== "reading") return
  if (messageSent) step = "opening"
  else if (host === "gone") end()
}

export function supervisorOpensHost(idReused: boolean) {
  if (step !== "opening") return
  if (host === "gone" && !idReused) {
    end()
    return
  }
  opened = host === "gone" ? "stranger" : "host"
  step = "joining"
}

export function supervisorJoinsJob() {
  if (step !== "joining") return
  inJob = true
  step = "launching"
}

export function supervisorStartsShell() {
  if (step !== "launching") return
  shell = "running"
  step = "announcing"
}

// Writing to a senpi that is gone fails, which also catches a stranger opened in its place.
export function supervisorAnnounces() {
  if (step !== "announcing") return
  if (host === "gone") end()
  else step = "watching"
}

export function shellStartsProgram() {
  if (shell !== "running" || program !== "none") return
  program = "running"
}

export function shellExitsByItself() {
  if (shell !== "running") return
  shell = "ended"
}

export function programExitsByItself() {
  if (program !== "running") return
  program = "ended"
}

export function supervisorReportsExit() {
  if (step !== "watching" || shell !== "ended" || exitReported) return
  if (host === "gone") end()
  else exitReported = true
}

export function supervisorFindsJobEmpty() {
  if (step !== "watching" || !exitReported || program === "running") return
  leftoversCut = program === "running"
  end()
}

export function supervisorSeesHostGone() {
  if (step !== "watching" || host !== "gone" || opened !== "host") return
  end()
}

// A stop, a timeout or a quit whose handler still gets its turn.
export function hostEndsSupervisor() {
  if (host === "gone" || !supervisorLives() || !handleHeld) return
  end()
}

export function supervisorIsKilled() {
  if (!supervisorLives()) return
  end()
}

export function hostQuits() {
  if (host !== "running") return
  host = "quitting"
}

export function budgetEnds() {
  if (host !== "quitting") return
  host = "gone"
}

export function hostDies() {
  if (host === "gone") return
  host = "gone"
}

// Whether the supervisor will still do something by itself now that senpi is gone.
const supervisorActs = () => supervisorLives() && (step !== "watching" || opened === "host" || (shell === "ended" && !exitReported))

export function everythingSettles() {
  if (host !== "gone" || supervisorActs()) return
  over = true
}

const somethingRuns = () => shell === "running" || program === "running"

export const quitLeavesNothingRunning = () => !over || !somethingRuns()
export const nothingRunsUnowned = () => !somethingRuns() || (supervisorLives() && inJob)
export const leftoversStayReachable = () =>
  shell !== "ended" || program !== "running" || host === "gone" || (supervisorLives() && handleHeld)
export const leftoversKeepRunning = () => !leftoversCut
