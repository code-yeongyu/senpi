// Two acquisitions of a writable terminal, plus dead-terminal teardown (#8006).
// Kitty pushes belong to a screen, not the process. Draining may pop before stop runs.
type Stop = "normal" | "ctrlZ" | "SIGTSTP"
type Exit = "exit" | "SIGINT" | "SIGTERM" | "exception"
let phase = "shell"
let generation = 0
let pendingResume = 0
let owns = false
let savedRaw = false
let raw = false
let alt = false
let mouse = false
let paste = false
let hidden = false
let noWrap = false
let sync = false
let keyboard = "off"
let wrongScreen = false
let pops = 0
let leaves = 0
let releases = 0
let resumeAlt = false
let reason = "none"
let terminalDead = false
let stdoutGuardArmed = false
let uncaughtDeadWrite = false

function acquire(fullscreen: boolean) {
  generation++
  owns = true
  phase = "running"
  alt = fullscreen
  noWrap = fullscreen
  mouse = fullscreen
  paste = true
  hidden = true
  raw = true
  keyboard = "probing"
  stdoutGuardArmed = true
  pops = 0
  leaves = 0
  reason = "none"
}

export function start(fullscreen: boolean, alreadyRaw: boolean) {
  if (phase !== "shell" || generation === 2) return
  savedRaw = alreadyRaw
  acquire(fullscreen)
}

export function pushKitty() {
  if (phase !== "running" || keyboard !== "probing") return
  keyboard = alt ? "alternate" : "main"
}

function drain() {
  if (keyboard === "alternate" || keyboard === "main") {
    if (alt !== (keyboard === "alternate")) wrongScreen = true
    pops++
  }
  keyboard = "off"
}

export function drainInput() {
  if (phase === "running") drain()
}

export function beginFrame() {
  if (phase === "running") sync = true
}

export function stop(event: Stop) {
  if (phase !== "running") return
  phase = "releasing"
  reason = event
  resumeAlt = alt
}

function release() {
  if (!owns) return
  sync = false
  drain()
  mouse = false
  paste = false
  noWrap = false
  if (alt) {
    alt = false
    leaves++
  }
  hidden = false
  raw = savedRaw
  owns = false
  releases++
}

export function finish(replayThrows: boolean) {
  const suspend = reason === "ctrlZ" || reason === "SIGTSTP"
  if (phase !== "releasing" || (replayThrows && (!alt || suspend))) return
  if (replayThrows) reason = "replayError"
  release()
  phase = suspend ? "suspended" : "shell"
  if (suspend) pendingResume = generation
}

export function emergency(event: Exit) {
  if (phase === "exited") return
  reason = event
  release()
  pendingResume = 0
  phase = "exited"
}

export function sigcont(token: 1 | 2) {
  if (token !== pendingResume || generation === 2) return
  pendingResume = 0
  acquire(resumeAlt)
}

export function detachTerminal() {
  if (terminalDead) return
  terminalDead = true
}

export function expireGuard() {
  if (owns || !stdoutGuardArmed) return
  stdoutGuardArmed = false
}

export function postStopSetTitle() {
  if (phase !== "shell" && phase !== "exited") return
  // ProcessTerminal.rawWrite arms the dead-terminal stdout guard before writing even after stop().
  stdoutGuardArmed = true
  if (terminalDead && !stdoutGuardArmed) uncaughtDeadWrite = true
}

function restored() {
  return !owns && raw === savedRaw && !alt && !mouse && !paste && !hidden && !noWrap && !sync && keyboard === "off"
}

export const shellRestored = () => (phase !== "shell" && phase !== "exited") || restored()
export const suspendRestored = () => phase !== "suspended" || restored()
export const kittyScreenOrder = () => !wrongScreen
export const noDoubleRelease = () => pops <= 1 && leaves <= 1 && releases === generation - (owns ? 1 : 0)
export const resumeOnce = () => (phase === "suspended" ? pendingResume === generation : pendingResume === 0)
export const deadTerminalWritesSafe = () => !uncaughtDeadWrite
