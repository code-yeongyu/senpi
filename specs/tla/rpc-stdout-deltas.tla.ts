// #9231: one compact delta, a rejected legacy update and a trailing raw event.
// Barriers flush synchronously but don't cancel callbacks already posted.
let accepted = 0
let delivered = 0
let callbacks = 0
let liveUsage = 1
let frozenUsage = 0
let writtenUsage = 0
let deltaPending = false
let invalidPending = false
let rawPending = false
let ordered = true
let barrier = 0
let errorWritten = false
let shutdownQueued = false
let stopped = false

export function enqueue() {
  if (stopped || accepted === 3) return
  if (accepted === delivered) callbacks++
  if (accepted === 0) {
    deltaPending = true
    frozenUsage = liveUsage
  } else if (accepted === 1) invalidPending = true
  else rawPending = true
  accepted++
}

export function providerAdvances() {
  if (stopped || accepted === 0 || liveUsage === 2) return
  liveUsage++
}

function write(position: number) {
  delivered++
  if (delivered !== position) ordered = false
}

export function flush(cause: "callback" | "reply" | "drain") {
  if (stopped) return
  if (cause === "callback") {
    if (callbacks === 0) return
    callbacks--
  } else barrier = accepted
  if (deltaPending) {
    writtenUsage = frozenUsage
    write(1)
    deltaPending = false
  }
  if (invalidPending) {
    write(2)
    errorWritten = true
    shutdownQueued = true
    invalidPending = false
  }
  if (rawPending) {
    write(3)
    rawPending = false
  }
}

export function shutdown() {
  if (stopped || !shutdownQueued) return
  stopped = true
}

export const snapshotAtEnqueue = () => delivered === 0 || writtenUsage === 1
export const fifoExactlyOnce = () => ordered && accepted === delivered +
  (deltaPending ? 1 : 0) + (invalidPending ? 1 : 0) + (rawPending ? 1 : 0)
export const flushBeforeBarrier = () => delivered >= barrier
export const scheduledIfPending = () => accepted === delivered || callbacks > 0
export const errorBeforeShutdown = () => !stopped || errorWritten
