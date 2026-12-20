// #9208: one socket with room for two unkeyed records A (one byte) and B (two bytes).
// A previous write may still be waiting for the sink when A arrives. This lets
// both records queue together; only writes of A and B count towards the wire.
let offered = 0
let queuedA = false
let queuedB = false
let bytes = 0
let wire = 0
let drains = 0
let phase = "idle"
let closed = false
let closedAt = -1

// One synchronous pass through drain(), up to its next await or loop exit.
// shift() uncharges the record before writeRaw, not on backpressure release.
function advance() {
  if (!closed && queuedA) {
    queuedA = false
    bytes--
    wire = wire * 10 + 1
    phase = "blocked"
  } else if (!closed && queuedB) {
    queuedB = false
    bytes -= 2
    wire = wire * 10 + 2
    phase = "blocked"
  } else phase = "settling"
}

function start() {
  drains++
  advance()
}

export function enqueue(alreadyBlocked: boolean) {
  if (closed || offered === 2 || (alreadyBlocked && offered !== 0)) return
  if (alreadyBlocked) {
    drains++
    phase = "blocked"
  }
  offered++
  if (offered === 1) {
    queuedA = true
    bytes++
  } else {
    queuedB = true
    bytes += 2
  }
  if (drains === 0) start()
}

// waitForDrainOrStall resolves on sink acceptance or close. The loop can
// finish here, while its promise still owns the drain until finally runs.
export function resume() {
  if (phase !== "blocked") return
  advance()
}

export function finalize() {
  if (phase !== "settling") return
  drains--
  phase = "idle"
  if (!closed && (queuedA || queuedB)) start()
}

export function close() {
  if (closedAt !== -1) return
  closedAt = wire
  closed = true
  queuedA = false
  queuedB = false
  bytes = 0
}

export const fifo = () => wire === 0 || wire === 1 || wire === 12
export const chargedOnlyWhileQueued = () => bytes === (queuedA ? 1 : 0) + (queuedB ? 2 : 0)
export const singleDrain = () => drains === (phase === "idle" ? 0 : 1)
export const noWritesAfterClose = () => closedAt === -1 || wire === closedAt
export const noStrandedRecord = () =>
  closedAt !== -1 || drains !== 0 || wire === (offered === 0 ? 0 : offered === 1 ? 1 : 12)
