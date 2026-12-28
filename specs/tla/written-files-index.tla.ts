// senpi#9700: the scanner's private index copy across a fresh copy, its first refresh,
// a killed holder's lock, a cell budget ending, a user index replacement and the session closing.
let session: "open" | "closed" = "open"
let source: 1 | 2 = 1
let copied: 0 | 1 | 2 = 0
let copyMtime: "none" | "source" | "now" = "none"
let refreshed = false
let saved = false
let lock: "none" | "stale" = "none"
let refreshing = false
let refreshStartStrikes: 0 | 1 | 2 | 3 = 0
let sameStatEdit = false
let lastReport: "none" | "clean" | "changed" | "unchecked" = "none"
let strikes: 0 | 1 | 2 | 3 = 0
let savedVerdict: "none" | "over_budget" = "none"

// The user runs git; the index changes and our copy no longer matches it.
export function replaceUserIndex() {
  if (session !== "open" || source === 2) return
  source = 2
}

// No git of this scanner is running on the copy here, so a lock left by a killed holder is removed.
function clearStaleLock() {
  if (lock === "stale") lock = "none"
}

// A copy is made from the current user index and keeps its modification time, so git
// still re-hashes entries written in the index's own second.
export function copy() {
  if (session !== "open" || copied === source || refreshing) return
  clearStaleLock()
  copied = source
  copyMtime = "source"
  refreshed = false
  saved = false
  refreshing = true
  refreshStartStrikes = strikes
}

// A replacement source index aborts the old refresh before the new copy is written.
export function stopRefresh() {
  if (!refreshing) return
  refreshing = false
}

// A git process killed while writing leaves the lock beside the copy; the refresh did not save it.
export function killHolder() {
  if (session !== "open" || !refreshing) return
  refreshing = false
  lock = "stale"
  refreshed = false
  saved = false
}

// An existing copy that is not refreshed starts its refresh again after clearing any stale lock.
export function restartRefresh() {
  if (session !== "open" || copied === 0 || copied !== source || refreshed || refreshing) return
  clearStaleLock()
  refreshing = true
  refreshStartStrikes = strikes
}

// The first refresh of a copy finishes, making scans fast without being needed to see edits.
export function refreshCompletes() {
  if (session !== "open" || !refreshing) return
  refreshing = false
  refreshed = true
  saved = lock === "none"
}

// An edit with the same size and mtime as the cached entry: only a racily clean entry is re-read.
export function editSameStat() {
  if (sameStatEdit) return
  sameStatEdit = true
  lastReport = "none"
}

export function scan() {
  if (session !== "open" || copied === 0 || copied !== source || !refreshed || refreshing) return
  lastReport = sameStatEdit && copyMtime === "source" ? "changed" : "clean"
}

// A scan's budget ends while the copy is refreshing: the cell gets the unchecked answer
// and no strike, and no over_budget verdict is stored for the folder.
export function budgetEnds() {
  if (session !== "open" || strikes >= 3) return
  lastReport = "unchecked"
  if (refreshing) return
  strikes++
  if (strikes === 3) savedVerdict = "over_budget"
}

// Closing the session ends the refresh process on every exit path.
export function closeSession() {
  if (session === "closed") return
  session = "closed"
  refreshing = false
}

export const editedFileNeverReportedClean = () => !sameStatEdit || lastReport !== "clean"
export const refreshedCopyIsSaved = () => !refreshed || saved
export const noStrikeWhileRefreshing = () => !refreshing || strikes === refreshStartStrikes
export const noRefreshOutlivesSession = () => session === "open" || !refreshing
export const overBudgetVerdictNeedsThreeStrikes = () => savedVerdict !== "over_budget" || strikes === 3
