// One server, one breaker window of five attempts and one manual reset.
// Keep a delayed failure from one transport, including its stdio diagnostic,
// while a direct failed-send retry or a manual reconnect can replace it.
// Every renewal passes through idle. Publish and handle are separate actions.
let generation = 0
let state = "connected"
let timer = -1
let attempts = 0
let manual = false
let direct = false
let pending = -1
let phase = "empty"
let staleWrite = false
let restartedWhileStopped = false

function transition(next: string) {
  state = next
  if (state !== "degraded") timer = -1
  else if (attempts === 5) {
    state = "suspended"
    timer = -1
  } else if (timer === -1) timer = generation
}

function renew() {
  generation++
  transition("connecting")
}

export function failedSend() {
  if (state === "connected") transition("degraded")
}

export function retrySend() {
  if (direct || state !== "degraded") return
  direct = true
  renew()
}

export function automatic() {
  if (timer < 0) return
  const due = timer
  timer = -1
  if (due !== generation || state === "disabled") return
  if (state === "suspended") restartedWhileStopped = true
  attempts++
  renew()
}

export function manualReconnect() {
  if (manual || state === "disabled") return
  manual = true
  attempts = 1
  renew()
}

export function connect(ok: boolean) {
  if (state !== "connecting" || pending === generation) return
  if (ok) transition("connected")
  else transition("degraded")
}

export function delayFailure() {
  if (phase !== "empty" || state !== "connecting") return
  pending = generation
  phase = "closing"
}

export function afterShutdown() {
  if (phase !== "closing") return
  phase = generation === pending ? "diagnosing" : "superseded"
}

export function afterDiagnosis() {
  if (phase !== "diagnosing") return
  if (generation !== pending) {
    phase = "superseded"
    return
  }
  phase = "failed"
  staleWrite = generation !== pending
  transition("degraded")
}

export function handleRejection() {
  if (phase !== "superseded" && phase !== "failed") return
  if (phase === "failed" && pending === generation && state !== "disabled" && state !== "suspended") {
    staleWrite = generation !== pending
    transition("degraded")
  }
  phase = "handled"
}

export function suspend() {
  if (state === "degraded") transition("suspended")
}

export function dispose() {
  if (state === "disabled") return
  generation++
  transition("disabled")
}

export const liveRetry = () => state !== "degraded" || timer === generation
export const retiredTimer = () => state === "degraded" || timer === -1
export const breakerBound = () => attempts <= 5
export const stoppedMeansStopped = () => !restartedWhileStopped
export const replacementOwnsHealth = () => !staleWrite
