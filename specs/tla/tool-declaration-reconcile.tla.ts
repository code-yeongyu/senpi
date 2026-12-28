// One synchronous tool reconciliation checkpoint compares the same declarations in
// both directions. A local fingerprint cache bounds normalization to one pass while
// still allowing a later checkpoint to start fresh.
type Phase = "idle" | "forward" | "reverse" | "done"

let phase: Phase = "idle"
let tools = 0
let index = 0
let serializations = 0
let cached = 0

export function start(count: 0 | 1 | 2 | 3) {
  if (phase !== "idle") return
  tools = count
  index = 0
  serializations = 0
  cached = 0
  phase = "forward"
}

export function forward() {
  if (phase !== "forward" || index >= tools) return
  serializations++
  cached++
  index++
  if (index >= tools) {
    index = 0
    phase = "reverse"
  }
}

export function reverse() {
  if (phase !== "reverse" || index >= tools) return
  if (cached === 0) serializations++
  index++
  if (index >= tools) phase = "done"
}

export function reset() {
  if (phase !== "done") return
  phase = "idle"
  tools = 0
  index = 0
  serializations = 0
  cached = 0
}

export const checkpointBound = () => phase === "idle" || serializations <= tools
export const cacheCoversForward = () => phase === "idle" || cached <= tools
export const reverseCompletes = () => phase !== "reverse" || index <= tools
export const freshCheckpoint = () => phase !== "idle" || (serializations === 0 && cached === 0)
