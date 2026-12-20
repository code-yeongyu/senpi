// One prompt, three rate-limit waits and a fourth failure (#8459).
// A threshold summary separates predicting a retry from picking a fallback.
// Parking the current model also excludes it at another thinking level.
type Candidate = "none" | "same" | "other"
let phase = "request"
let active = true
let calls = 1
let retries = 0
let waits = 0
let candidate = "none"
let predicted = false
let parked = false
let summary = false
let children = false
let successor = false
let cause = "none"
let state = "running"
let continuationQueued = false

function publish() {
  continuationQueued = active && predicted
  if (continuationQueued || active) state = "running"
  else if (children) state = "waiting_children"
  else if (cause === "provider-error") state = "failed"
  else if (cause === "clean") state = "done"
  else state = "waiting_human"
}

function failedAttempt() {
  cause = "provider-error"
  publish()
}

export function shortHint429() {
  if (phase !== "request" || retries === 3) return
  predicted = true
  phase = "backoff"
  waits++
  failedAttempt()
}

export function retry() {
  if (phase !== "backoff") return
  retries++
  calls++
  phase = "request"
}

export function last429(next: Candidate, child: boolean) {
  if (phase !== "request" || retries !== 3) return
  candidate = next
  children = child
  predicted = next !== "none"
  phase = "threshold"
  failedAttempt()
}

export function acceptSummary() {
  if (phase !== "threshold") return
  summary = true
  phase = "fallback"
  publish()
}

export function decide() {
  if (phase !== "fallback") return
  parked = true
  if (candidate === "other") {
    calls++
    successor = true
    phase = "other"
  } else phase = "settled"
  publish()
}

export function endOther(success: boolean) {
  if (phase !== "other") return
  predicted = false
  cause = success ? "clean" : "provider-error"
  phase = "settled"
  publish()
}

export function idle() {
  if (phase !== "settled") return
  active = false
  phase = "idle"
  publish()
}

export function childDone() {
  if (!children) return
  children = false
  publish()
}

export const settledRunHasNoPhantomRetry = () => active || (!continuationQueued && state !== "running")
export const terminalCause = () => active || successor || children || (state === "failed" && cause === "provider-error")
export const preserveChildren = () => active || !children || state === "waiting_children"
export const boundedAttempts = () => waits <= 3 && calls === 1 + retries + (successor ? 1 : 0)
export const noSameModelAfterPark = () => !parked || !successor || candidate === "other"
export const compactionBeforeFallback = () => !successor || summary
export const noLostRecovery = () => active || children || cause !== "clean" || state === "done"
export const liveWork = () => !active || state === "running"
