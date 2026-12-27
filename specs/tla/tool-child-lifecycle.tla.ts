// One ToolChildClient.start attempt, one advertised inline job with a backstop.
// The child answers pings. A signal is not an exit: onExit runs separately.
type Bootstrap = "waiting" | "compatible" | "stale" | "mismatch" | "timeout" | "exited" | "failed"
let bootstrap: Bootstrap = "waiting"
let phase = "spawning"
let exited = false
let submitted = false
let wasLive = false
let preAborted = false
let dispatched = false
let pending = false
let settlements = 0
let replySeen = false
let aborted = false
let expired = false
let cancels = 0
let acknowledged = false
let owned = false
let timer = "off"
let termSent = false
let killSent = false

// client.ts: first frame, generation and protocol must all match.
export function ready(outcome: Bootstrap) {
  if (phase !== "spawning" || outcome === "waiting") return
  bootstrap = outcome
  phase = outcome === "compatible" ? "live" : "dead"
}

function settle() {
  pending = false
  settlements++
}

export function run(alreadyAborted: boolean) {
  if (submitted) return
  submitted = true
  wasLive = phase === "live"
  preAborted = alreadyAborted
  if (phase !== "live" || alreadyAborted) return settle()
  dispatched = true
  pending = true
}

// job-supervisor.ts: the first cancel sets both timers. Model the next
// callback, not elapsed time; job-supervisor.test.ts checks exact offsets.
function cancel() {
  if (cancels !== 0) return
  cancels++
  owned = true
  timer = "term"
}

function stopTimers() {
  if (!owned) return
  owned = false
  timer = "off"
}

export function abort() {
  if (!pending || aborted) return
  aborted = true
  cancel()
}

// A deadline rejects synchronously. A prior abort keeps its original ladder.
export function deadline() {
  if (!pending) return
  expired = true
  settle()
  cancel()
}

// entry.ts aborts the running job and replies even if the job already ended.
export function cancelAck() {
  if (phase !== "live" || cancels === 0 || acknowledged) return
  acknowledged = true
  stopTimers()
}

// client.ts ignores a late result, error or refusal after pending removal.
export function reply() {
  if (phase !== "live" || !dispatched || replySeen) return
  replySeen = true
  if (!pending) return
  settle()
  stopTimers()
}

export function termDue() {
  if (timer !== "term") return
  termSent = true
  timer = "kill"
}

export function killDue() {
  if (timer !== "kill") return
  killSent = true
  stopTimers()
}

export function exit() {
  if (phase !== "live") return
  phase = "dead"
  exited = true
  stopTimers()
  if (pending) settle()
}

export const startupResolves = () =>
  bootstrap === "waiting" || (bootstrap === "compatible" && !exited ? phase === "live" : phase === "dead")
export const dispatchExactlyWhenReady = () => dispatched === (submitted && wasLive && !preAborted)
export const singleSettlement = () => settlements === (submitted && !pending ? 1 : 0)
export const pendingUntilTerminal = () => pending === (dispatched && !expired && !replySeen && !exited)
export const oneCancel = () => cancels === (aborted || expired ? 1 : 0)
export const timersStayReachable = () => owned === (timer !== "off")
export const cancellationStops = () => (!acknowledged && !exited && !killSent && !(replySeen && !expired)) || timer === "off"
export const unacknowledgedEscalates = () =>
  cancels === 0 || acknowledged || exited || killSent || (replySeen && !expired) || timer === (termSent ? "kill" : "term")
export const orderedSignals = () => (!killSent || termSent) && (!termSent || cancels === 1)
