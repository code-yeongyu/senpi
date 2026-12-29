// #9993: a running assistant is not a history entry. The attachment baseline
// reaches the peer before its acknowledgement; the snapshot has a later cut.
const SeedFromReplay = true
let phase = "outside"
let message = "idle"
let written = 0
let replay = 0
let atCut = 0
let pending = 0
let visible = 0
let finished = false

export function start() {
  if (message !== "idle") return
  message = "growing"
}

export function delta() {
  if (message !== "growing" || written === 4) return
  written++
  if (phase === "baseline" || phase === "subscribed") replay++
  if (phase === "marked") pending++
  if (phase === "live") visible++
}

export function end() {
  if (message !== "growing") return
  message = "done"
  if (phase === "marked") finished = true
  if (phase === "live") visible = written
}

export function attach() {
  if (phase !== "outside") return
  phase = "baseline"
  if (message === "growing") replay = written
}

export function acknowledge() {
  if (phase !== "baseline") return
  phase = "subscribed"
}

export function marker() {
  if (phase !== "subscribed") return
  phase = "marked"
  // Finished text is in history. Running text only exists in the replay.
  if (message === "done") atCut = written
  else if (SeedFromReplay) atCut = replay
}

export function install() {
  if (phase !== "marked") return
  visible = finished ? written : atCut + pending
  phase = "live"
}

export const completePrefix = () => phase !== "live" || visible === written
