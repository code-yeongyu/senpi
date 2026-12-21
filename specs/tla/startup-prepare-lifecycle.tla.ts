// #9215: user-facing startup handoff. Bun runs the snapshot directly; Node
// prepares the snapshot child before handing the launch to the claimed entry.
type Runtime = "node" | "bun"
type Snapshot = "absent" | "building" | "prepared" | "claimed" | "handed-off"
type Prepare = "idle" | "running" | "finished" | "skipped"

let runtime: Runtime = "node"
let snapshot: Snapshot = "absent"
let prepare: Prepare = "idle"
let handoffs = 0
let localRuns = 0
let markerBuildId = ""
let claimedBuildId = ""

export function configure(next: Runtime) {
  if (snapshot !== "absent") return
  runtime = next
}

export function beginBuild(buildId = "build") {
  if (snapshot !== "absent") return
  snapshot = "building"
  markerBuildId = buildId
}

export function finishBuild() {
  if (snapshot !== "building" || markerBuildId === "") return
  snapshot = "prepared"
}

export function claim() {
  if (snapshot !== "prepared" || markerBuildId === "") return
  claimedBuildId = markerBuildId
  snapshot = "claimed"
}

export function prepareChild() {
  if (runtime === "bun" || snapshot !== "claimed" || prepare !== "idle") return
  prepare = "running"
}

export function finishPrepare() {
  if (prepare !== "running") return
  prepare = "finished"
}

export function skipPrepareOnBun() {
  if (runtime !== "bun" || prepare !== "idle") return
  prepare = "skipped"
}

export function handoff() {
  if (snapshot !== "claimed" || claimedBuildId === "") return
  if (runtime === "node" && prepare !== "finished") return
  if (runtime === "bun" && prepare !== "skipped") return
  handoffs++
  snapshot = "handed-off"
}

export function runHere() {
  if (snapshot !== "handed-off" || localRuns > 0) return
  localRuns++
}

export const noHandoffBeforeMarker = () =>
  (snapshot !== "claimed" && snapshot !== "handed-off") ||
  markerBuildId !== "" && claimedBuildId === markerBuildId
export const nodePreparesBeforeHandoff = () =>
  runtime !== "node" || snapshot !== "handed-off" || prepare === "finished"
export const bunSkipsSerializedPrepare = () =>
  runtime !== "bun" || snapshot !== "handed-off" || prepare === "skipped"
export const oneHandoff = () => handoffs <= 1
// A handed-off launch may execute exactly once locally; the invariant guards
// against duplicate execution rather than forbidding the legitimate run.
export const exclusiveExecution = () => localRuns <= 1
