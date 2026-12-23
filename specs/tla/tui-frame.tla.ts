// Two rows. Width changes the first row's wrap; the second may be empty or clipped.
// Stage a complete payload before writing. Atomic presentation requires DEC 2026 support.
type Size = 1 | 2
let width = 1
let height = 1
let extra = false
let pending = false
let frameWidth = 1
let frameHeight = 1
let frameExtra = false
let phase = "idle"
let sync = false
let synchronized = false
let first = 1
let second = 0
let shownFirst = 1
let shownSecond = 0
let beforeFirst = 1
let beforeSecond = 0
let row = 1
let col = 1
let unframed = false
let redundant = false

export function resize(w: Size, h: Size) {
  if (phase === "stopped") return
  width = w
  height = h
  pending = true
}

export function content(hasExtra: boolean) {
  if (phase === "stopped") return
  extra = hasExtra
  pending = true
}

export function begin() {
  if (!pending || phase !== "idle") return
  frameWidth = width
  frameHeight = height
  frameExtra = extra
  beforeFirst = shownFirst
  beforeSecond = shownSecond
  pending = false
  phase = "staging"
}

export function writeRow() {
  if (phase !== "staging") return
  first = frameWidth
  if (frameExtra && frameHeight === 2) second = 3
  phase = "tail"
}

export function clearRemoved() {
  if (phase !== "tail") return
  if (!frameExtra || frameHeight === 1) second = 0
  phase = "ready"
}

export function flush(supportsSync: boolean) {
  if (phase !== "ready") return
  // Discard a superseded layout before emitting any bytes.
  if (pending) {
    first = shownFirst
    second = shownSecond
    phase = "idle"
    return
  }
  const same = first === shownFirst && second === shownSecond
  if (same) {
    phase = "idle"
    return
  }
  redundant = same
  sync = true
  synchronized = supportsSync
  // Terminals ignoring the markers can show a prefix before the rest of the payload.
  if (!synchronized) shownFirst = first
  phase = "writing"
}

export function positionCursor(atEnd: boolean) {
  if (phase !== "writing") return
  const boundary = atEnd ? frameWidth : 0
  col = boundary < frameWidth ? boundary + 1 : frameWidth
  row = second === 0 ? 1 : 2
  if (!synchronized) shownSecond = second
  if (!sync) unframed = true
  phase = "positioned"
}

export function commit() {
  if (phase !== "positioned") return
  if (synchronized) {
    shownFirst = first
    shownSecond = second
  }
  sync = false
  phase = "idle"
}

export function stop() {
  sync = false
  phase = "stopped"
}

export const atomicFrame = () => !synchronized || !sync || (shownFirst === beforeFirst && shownSecond === beforeSecond)
export const changedWritesFramed = () => !unframed
export const noEmptyFrame = () => !redundant
export const stopClosesSync = () => phase !== "stopped" || !sync
export const cupInBounds = () =>
  phase !== "positioned" || (row >= 1 && row <= frameHeight && col >= 1 && col <= frameWidth)
export const latestLayout = () => pending || phase !== "idle" || (shownFirst === width && frameHeight === height)
export const cleanTail = () => pending || phase !== "idle" || shownSecond === (extra && height === 2 ? 3 : 0)
