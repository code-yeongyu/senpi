// #9223: two reload() calls on one session. One veto at a time; the second
// call can enter while the first rebuild loads or waits in shutdown (#2852).
// Busy stands for prompt admission, session start or delivery of agent_settled.
let gate = "idle"
let requests = 0
let busyAtEntry = 0
let vetoCalls = 0
let vetoed = 0
let busyAfterVeto = 0
let skipped = 0
let queued = 0
let running = 0
let work = 0
let started = 0
let disposedAt = -1
let current = 1
let captured = 0
let retired = 0
let rejected = 0
let recovered = 0
let shut = 0
let shutdowns = 0
let abandoned = 0
let tail = "ready"

export function request(busy: boolean) {
  if (disposedAt >= 0 || requests === 2 || gate !== "idle") return
  requests++
  if (busy) busyAtEntry++
  if (!busy) {
    vetoCalls++
    gate = "veto"
  }
}

export function afterVeto(busy: boolean, cancelled: boolean) {
  if (gate !== "veto") return
  if (busy || cancelled) vetoed++
  gate = busy || cancelled ? "idle" : "checked"
}

// The await in reload() gives admission another chance after the veto's
// own busy check. Acquiring the work barrier and queuing are synchronous.
export function admit(busy: boolean) {
  if (gate !== "checked") return
  gate = "idle"
  if (busy) busyAfterVeto++
  if (busy) return
  work++
  queued++
}

export function dispose() {
  if (disposedAt === -1) disposedAt = started
}

// The tail callback takes the runner current when it starts, not the one
// current at enqueue. Disposal suppresses queued work, not an existing load.
export function begin() {
  if (queued === 0 || running !== 0) return
  queued--
  if (disposedAt >= 0) {
    skipped++
    work--
    return
  }
  tail = "pending"
  running++
  started++
  captured = current
  shut = 0
}

// The next extensions are loaded, so the current runner is shut down (#9485).
export function shutDown() {
  if (running === 0 || shut === 1 || disposedAt >= 0) return
  shut = 1
  shutdowns++
}

// A load that fails before the shutdown leaves the current runner alone. Only
// the load repeated for a trust change can fail after it; that runner receives
// session_start again. The caller sees rejection, but the tail catches it. A
// session disposed meanwhile installs nothing.
export function finish(loadFailed: boolean) {
  if (running === 0) return
  if (!loadFailed && shut === 0 && disposedAt === -1) return
  running--
  if (loadFailed) {
    rejected++
    if (shut === 1) recovered++
  } else if (disposedAt !== -1) {
    abandoned += shut
  } else {
    current++
    retired = retired * 10 + captured
  }
  tail = "ready"
  work--
}

export const busySkipsVeto = () => busyAtEntry + vetoCalls === requests
export const everyRequestAccountedFor = () =>
  vetoCalls === vetoed + busyAfterVeto + queued + started + skipped + (gate === "idle" ? 0 : 1)
export const serialRebuild = () => running <= 1
export const noStartAfterDisposal = () => disposedAt === -1 || started === disposedAt
export const barrierCoversTail = () => work === queued + running
export const retireCurrent = () => retired === (current === 1 ? 0 : current === 2 ? 1 : 12)
export const tailAcceptsNext = () => running !== 0 || tail === "ready"
export const shutRunnerIsAnswered = () =>
  shutdowns === recovered + abandoned + (current - 1) + (running === 1 ? shut : 0)
export const restartOnlyAfterFailure = () => recovered <= rejected
