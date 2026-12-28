// Bun launcher decision table for the pure resolver in bun-runtime.ts and the
// one-way process handoff in cli.ts. Every input is injected; no host PATH is used.
type Runtime = "node" | "bun"
type Pin = "none" | "node" | "bun" | "unknown"
type Install = "source" | "package" | "bun-global"
type Bun = "missing" | "old" | "current"
type Decision = "pending" | "stay" | "reexec"
type Reason = "none" | "already-bun" | "runtime-pinned-node" | "inspector" | "not-bun-install" | "bun-not-found" | "bun-too-old" | "reexec"

let phase = "config"
let runtime: Runtime = "node"
let pin: Pin = "none"
let inspector = false
let install: Install = "source"
let bun: Bun = "missing"
let decision: Decision = "pending"
let reason: Reason = "none"
let handoffs = 0
let terminated = false
let ranLocal = false

export function chooseRuntime(next: Runtime) {
  if (phase !== "config") return
  runtime = next
}

export function choosePin(next: Pin) {
  if (phase !== "config") return
  pin = next
}

export function chooseInspector(next: boolean) {
  if (phase !== "config") return
  inspector = next
}

export function chooseInstall(next: Install) {
  if (phase !== "config") return
  install = next
}

export function chooseBun(next: Bun) {
  if (phase !== "config") return
  bun = next
}

function stay(next: Reason) {
  decision = "stay"
  reason = next
  phase = "decided"
}

function decideReexec() {
  decision = "reexec"
  reason = "reexec"
  phase = "decided"
}

export function decide() {
  if (phase !== "config") return
  if (runtime === "bun") return stay("already-bun")
  if (pin === "node") return stay("runtime-pinned-node")
  if (inspector) return stay("inspector")
  const trusted = pin === "bun" || install === "bun-global"
  if (!trusted && install === "source") return stay("not-bun-install")
  if (bun === "missing") return stay("bun-not-found")
  if (!trusted && bun !== "current") return stay("bun-too-old")
  decideReexec()
}

export function handoff() {
  if (phase !== "decided" || decision !== "reexec" || terminated) return
  handoffs++
  terminated = true
  phase = "terminated"
}

export function runLocal() {
  if (phase !== "decided" || decision !== "stay") return
  ranLocal = true
  phase = "local"
}

function eligibleNode() {
  return runtime === "node" && pin !== "node" && !inspector && bun !== "missing" &&
    (pin === "bun" || install === "bun-global" || (install === "package" && bun === "current"))
}

export const alreadyBunStays = () =>
  phase === "config" || runtime !== "bun" || decision === "stay" && reason === "already-bun"
export const nodePinWins = () =>
  phase === "config" || runtime === "bun" || pin !== "node" || decision === "stay" && reason === "runtime-pinned-node"
export const inspectorWins = () =>
  phase === "config" || runtime === "bun" || pin === "node" || !inspector || decision === "stay" && reason === "inspector"
export const sourceNeverReexecs = () =>
  phase === "config" || install !== "source" || pin === "bun" || decision !== "reexec"
export const missingBunStays = () => phase === "config" || bun !== "missing" || decision !== "reexec"
export const oldDiscoveredBunStays = () =>
  phase === "config" || bun === "current" || pin === "bun" || install === "bun-global" || decision !== "reexec"
export const eligibleNodeReexecs = () =>
  phase === "config" || !eligibleNode() || (decision === "reexec" && reason === "reexec")
export const stayNeverHandsOff = () =>
  (handoffs === 0 || decision === "reexec") && (decision !== "stay" || !terminated)
export const exclusiveExecution = () => !ranLocal || (handoffs === 0 && decision === "stay")
export const oneHandoff = () => handoffs <= 1
export const reexecTerminates = () => handoffs === 0 || terminated
