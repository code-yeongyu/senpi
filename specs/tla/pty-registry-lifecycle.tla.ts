// SessionRegistry capacity reservation and teardown cleanup lifecycle (senpi#9289).
let maxSessions = 1
let entries = 0
let pendingCreates = 0
let createRejected = 0
let teardown = false
let detachedFailure = false
let stopFailureFirst = false
let stoppedFirst = false
let stoppedSecond = false
let killedFirst = false
let killedSecond = false
let detachedCleanedFirst = false
let detachedCleanedSecond = false
let removedFirst = false
let removedSecond = false
let teardownComplete = false
let steps = 0

function canStep() {
  if (steps >= 12) return false
  steps++
  return true
}

export function startCreate() {
  if (!canStep()) return
  if (entries + pendingCreates >= maxSessions) {
    if (createRejected === 0) createRejected++
    return
  }
  pendingCreates++
}

export function finishCreate() {
  if (!canStep()) return
  if (pendingCreates === 0) return
  pendingCreates--
  if (entries < maxSessions) entries++
}

export function startTeardown() {
  if (!canStep()) return
  if (teardown) return
  teardown = true
}

// Detached cleanup may fail with EPERM, but the live shell still enters stop.
export function stopFirst() {
  if (!canStep()) return
  if (!teardown || stoppedFirst || stopFailureFirst) return
  detachedFailure = true
  stoppedFirst = true
}

// Shell stop or force-kill may reject; finally still runs detached cleanup before removal.
export function stopFailFirst() {
  if (!canStep()) return
  if (!teardown || stoppedFirst || stopFailureFirst) return
  stopFailureFirst = true
}

export function stopSecond() {
  if (!canStep()) return
  if (!teardown || stoppedSecond) return
  stoppedSecond = true
}

export function forceKillFirst() {
  if (!canStep()) return
  if (!stoppedFirst || killedFirst) return
  killedFirst = true
}

export function forceKillSecond() {
  if (!canStep()) return
  if (!stoppedSecond || killedSecond) return
  killedSecond = true
}

export function cleanDetachedFirst() {
  if (!canStep()) return
  if ((!killedFirst && !stopFailureFirst) || detachedCleanedFirst) return
  detachedCleanedFirst = true
}

export function cleanDetachedSecond() {
  if (!canStep()) return
  if (!killedSecond || detachedCleanedSecond) return
  detachedCleanedSecond = true
}

export function removeFirst() {
  if (!canStep()) return
  if (!detachedCleanedFirst || removedFirst) return
  removedFirst = true
  if (entries > 0) entries--
}

export function removeSecond() {
  if (!canStep()) return
  if (!detachedCleanedSecond || removedSecond) return
  removedSecond = true
  if (entries > 0) entries--
}

export function finishTeardown() {
  if (!canStep()) return
  if (!teardown || !removedFirst || !removedSecond) return
  teardownComplete = true
}

export const capacityNeverExceeded = () => entries + pendingCreates <= maxSessions
export const reservationIsReleased = () => pendingCreates >= 0
export const rejectedCreateDoesNotReserve = () => createRejected === 0 || pendingCreates <= maxSessions - entries
export const detachedFailureStillStopsShell = () => !detachedFailure || stoppedFirst
export const noRemoveBeforeDetachedCleanup = () =>
  (!removedFirst || detachedCleanedFirst) && (!removedSecond || detachedCleanedSecond)
export const stopFailureStillCleansDetached = () => !teardownComplete || !stopFailureFirst || detachedCleanedFirst
export const completedTeardownKilledOrFailedStop = () =>
  !teardownComplete || ((killedFirst || stopFailureFirst) && killedSecond)
export const completedTeardownRemovedEveryEntry = () => !teardownComplete || (removedFirst && removedSecond)
