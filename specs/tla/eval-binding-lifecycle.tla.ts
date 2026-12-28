// Eval binding lifecycle.kernel: one live signal belongs to one kernel generation. Explicit reset and
// implicit kernel replacement (crash, idle park, JS worker recovery) must abort the prior signal and
// issue a fresh distinct signal before any cell dispatches on the replacement kernel.
type Phase = "idle" | "admitted" | "dispatched"

let phase: Phase = "idle"
let kernelEpoch = 0
let signalEpoch = 0
let signalId = 1
let aborted = new Set<number>()
let lastCellSignal = 0
let lastCellSignalEpoch = 0
let lastCellKernelEpoch = 0
let lastCellSignalLive = true
let replacementSignalFresh = true

function resetKernel() {
  aborted.add(signalId)
  signalId++
  signalEpoch = kernelEpoch
}

export function explicitReset() {
  if (phase !== "idle" || kernelEpoch >= 2) return
  kernelEpoch++
  resetKernel()
}

export function implicitKernelRestart() {
  if (phase !== "idle" || kernelEpoch >= 2) return
  kernelEpoch++
  resetKernel()
}

export function admitCell() {
  if (phase !== "idle") return
  phase = "admitted"
}

export function runCellAndDispatch() {
  if (phase !== "admitted") return
  replacementSignalFresh =
    lastCellSignal === 0 || kernelEpoch === lastCellKernelEpoch || signalId !== lastCellSignal
  lastCellSignal = signalId
  lastCellSignalEpoch = signalEpoch
  lastCellKernelEpoch = kernelEpoch
  lastCellSignalLive = !aborted.has(signalId)
  phase = "dispatched"
}

export function finishCell() {
  if (phase !== "dispatched") return
  phase = "idle"
}

export const dispatchedWithStaleKernel = () =>
  lastCellSignal === 0 || (lastCellSignalEpoch === lastCellKernelEpoch && lastCellSignalLive)

export const priorSignalAborted = () =>
  lastCellSignal === 0 || lastCellSignal === signalId || aborted.has(lastCellSignal)

export const replacementIssuesFreshSignal = () => replacementSignalFresh
