// SessionRegistry capacity reservation, eviction of exited slots (senpi#9595) and teardown cleanup lifecycle (senpi#9289).
// The registry starts at its cap with exited sessions, so every create has to evict one first.
let maxSessions = 2
let live = 0
let exited = 2
// Slots whose one shared cleanup runs. They stay in the registry until it ends (senpi#6201).
let evictingForCreate = 0
let evictingForSweep = 0
// Admitted creates: deciding what to do next, waiting for their own eviction, or free to add their session.
let checking = 0
let ready = 0
let createRejected = 0
let cleanupFailed = false
let spuriousRefusal = false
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

// Live sessions and reservations are counted together before anything waits.
export function startCreate() {
  if (!canStep()) return
  if (live + checking + evictingForCreate + ready >= maxSessions) {
    if (createRejected === 0) createRejected++
    return
  }
  checking++
}

// One pass of the loop: fits, claims an unclaimed exited slot, waits for a running eviction, or refuses.
export function checkCreate() {
  if (!canStep()) return
  if (checking === 0) return
  const evicting = evictingForCreate + evictingForSweep
  const overflow = live + exited + evicting + checking + evictingForCreate + ready - maxSessions
  if (overflow <= 0) {
    checking--
    ready++
  } else if (overflow > evicting && exited > 0) {
    checking--
    exited--
    evictingForCreate++
  } else if (evicting === 0) {
    checking--
    spuriousRefusal = true
  }
}

export function startSweep() {
  if (!canStep()) return
  if (exited === 0) return
  exited--
  evictingForSweep++
}

export function finishCreateEviction() {
  if (!canStep()) return
  if (evictingForCreate === 0) return
  evictingForCreate--
  checking++
}

export function finishSweepEviction() {
  if (!canStep()) return
  if (evictingForSweep === 0) return
  evictingForSweep--
}

// A cleanup that rejects ends its own create and leaves the slot for another try.
export function failCreateEviction() {
  if (!canStep()) return
  if (evictingForCreate === 0 || cleanupFailed) return
  cleanupFailed = true
  evictingForCreate--
  exited++
}

export function finishCreate() {
  if (!canStep()) return
  if (ready === 0) return
  ready--
  live++
}

export function exitSession() {
  if (!canStep()) return
  if (teardown || live === 0) return
  live--
  exited++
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
  if (live > 0) live--
}

export function removeSecond() {
  if (!canStep()) return
  if (!detachedCleanedSecond || removedSecond) return
  removedSecond = true
  if (live > 0) live--
}

export function finishTeardown() {
  if (!canStep()) return
  if (!teardown || !removedFirst || !removedSecond) return
  teardownComplete = true
}

export const capacityNeverExceeded = () => live + exited + evictingForCreate + evictingForSweep <= maxSessions
export const liveNeverOvercommitted = () => live + checking + evictingForCreate + ready <= maxSessions
export const reservationIsReleased = () => checking >= 0 && ready >= 0 && evictingForCreate >= 0
// An admitted create is never refused: exited slots, claimed or not, always cover its reservation.
export const admittedCreateIsNeverRefused = () => !spuriousRefusal
export const detachedFailureStillStopsShell = () => !detachedFailure || stoppedFirst
export const noRemoveBeforeDetachedCleanup = () =>
  (!removedFirst || detachedCleanedFirst) && (!removedSecond || detachedCleanedSecond)
export const stopFailureStillCleansDetached = () => !teardownComplete || !stopFailureFirst || detachedCleanedFirst
export const completedTeardownKilledOrFailedStop = () =>
  !teardownComplete || ((killedFirst || stopFailureFirst) && killedSecond)
export const completedTeardownRemovedEveryEntry = () => !teardownComplete || (removedFirst && removedSecond)
