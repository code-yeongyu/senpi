// One session whose terminal state outlives its process (terminal/manifest-lease.ts, lease-keeper.ts, orphan-reaper.ts,
// restore-session.ts). The old host runs one persistent watch and holds the session's lease. It can shut down, crash and
// leave the watch running, or stay. A new host opens the same session, waits for the lease and then restores the watch.
// A process id is used again once its process is gone, so a pid names a process only together with its start instant.
type Reading = "clear" | "unclear"

let oldHost = "running"
let newHost = "none"
let lease = "old"
// The old watch, and what its recorded pid names now.
let oldWatch = "running"
let watchPid = "watch"
let newWatch = "none"
let restores = 0
let told = "nothing"
let strangerKilled = false

export function oldHostShutsDown() {
  if (oldHost !== "running") return
  oldHost = "gone"
  if (oldWatch === "running") {
    oldWatch = "ended"
    watchPid = "nobody"
  }
  lease = "free"
}

// The lease file and the watch stay behind.
export function oldHostCrashes() {
  if (oldHost !== "running") return
  oldHost = "gone"
}

export function oldWatchEnds() {
  if (oldWatch !== "running") return
  oldWatch = "ended"
  watchPid = "nobody"
}

export function watchPidIsReused() {
  if (watchPid !== "nobody") return
  watchPid = "stranger"
}

export function newHostOpens() {
  if (newHost !== "none") return
  newHost = "waiting"
}

// A live holder keeps the lease.
export function takeLease() {
  if (newHost !== "waiting") return
  if (lease === "old" && oldHost === "running") return
  lease = "new"
  newHost = "taking"
}

export function startRestore() {
  if (newHost !== "taking") return
  newHost = "restoring"
}

// Only start instant and content together prove that the pid is still the watch. Otherwise the process stays, and the
// session is told.
export function endOldWatch(reading: Reading) {
  if (newHost !== "restoring" || told !== "nothing") return
  if (watchPid === "nobody") {
    told = "clean"
    return
  }
  if (reading === "unclear" || watchPid === "stranger") {
    told = "unverified"
    return
  }
  told = "clean"
  if (watchPid === "stranger") strangerKilled = true
  else oldWatch = "ended"
  watchPid = "nobody"
}

export function respawnWatch() {
  if (newHost !== "restoring" || told === "nothing") return
  newWatch = "running"
  restores++
  newHost = "owner"
}

// A quit can land while the lease is being taken. It is given back then too, or no host could ever take it.
// A running restore is finished first.
export function newHostQuits() {
  if (newHost !== "waiting" && newHost !== "taking" && newHost !== "owner") return
  if (newHost !== "waiting") lease = "free"
  if (newWatch === "running") newWatch = "ended"
  newHost = "gone"
}

export const oneHostRunsTheWatches = () => newWatch !== "running" || oldHost !== "running"
export const noStrangerIsKilled = () => !strangerKilled
export const aSecondCopyIsSaid = () => newWatch !== "running" || oldWatch !== "running" || told === "unverified"
export const restoredOnce = () => restores <= 1
export const leaseHasALiveOwner = () => newHost !== "gone" || lease !== "new"
