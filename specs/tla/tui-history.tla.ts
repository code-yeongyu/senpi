// Fullscreen, one visible row. A prefix may be inserted, the first source may wrap,
// and the second source ("word") may be followed by one more row. Rows are one-based.
type Source = "first" | "word"
let phase = "active"
let prefix = false
let wrapped = false
let appended = false
let top = 2
let anchor = "tail"
let selected = "none"
let selectedRow = 0
let pendingText = "none"
let requested = "none"
let delivered = "none"
let accepted = false
let nativeReplays = 0
let transcriptExit = false

function firstRow() {
  return prefix ? 2 : 1
}

function wordRow() {
  return firstRow() + (wrapped ? 2 : 1)
}

function endRow() {
  return wordRow() + (appended ? 1 : 0)
}

function sourceAt(row: number) {
  if (row === firstRow()) return "first"
  if (row === wordRow()) return "word"
  return "other"
}

function layout() {
  if (anchor === "tail") top = endRow()
  else top = anchor === "first" ? firstRow() : wordRow()
  if (selected !== "none") selectedRow = selected === "first" ? firstRow() : wordRow()
}

export function scroll(to: Source) {
  if (phase !== "active") return
  anchor = to
  layout()
}

export function follow() {
  if (phase !== "active") return
  anchor = "tail"
  layout()
}

export function prepend() {
  if (phase !== "active" || prefix) return
  prefix = true
  layout()
}

export function append() {
  if (phase !== "active" || appended) return
  appended = true
  layout()
}

export function reflow() {
  if (phase !== "active") return
  wrapped = !wrapped
  layout()
}

export function select() {
  if (phase !== "active" || sourceAt(top) === "other") return
  selected = sourceAt(top)
  selectedRow = top
}

export function clearSelection() {
  selected = "none"
  selectedRow = 0
}

export function copy() {
  if (phase !== "active" || selected === "none" || pendingText !== "none") return
  delivered = "none"
  accepted = false
  requested = selected
  pendingText = sourceAt(selectedRow)
}

export function completeCopy(success: boolean) {
  if (pendingText === "none") return
  accepted = success
  if (success) delivered = pendingText
  pendingText = "none"
}

export function handoff() {
  if (phase !== "active") return
  phase = "away"
  clearSelection()
  pendingText = "none"
}

export function resume() {
  if (phase === "away") phase = "active"
}

export function exit(transcript: boolean) {
  if (phase !== "active") return
  phase = "exited"
  transcriptExit = transcript
  if (transcript) nativeReplays++
  pendingText = "none"
}

export const viewportBounds = () => top >= 1 && top <= endRow()
export const pinnedSource = () => anchor === "tail" || sourceAt(top) === anchor
export const followTail = () => anchor !== "tail" || top === endRow()
export const selectionMatchesSource = () => selected === "none" || sourceAt(selectedRow) === selected
export const copyMatchesRequest = () => !accepted || delivered === requested
export const failedCopySilent = () => accepted || delivered === "none"
export const cancelOnRelease = () => phase === "active" || pendingText === "none"
export const historyOnce = () => nativeReplays === (transcriptExit ? 1 : 0)
