// A host start (modes/rpc/host-ensure-start.ts) whose launcher can end at any point: the supervisor hears on the startup
// pipe that its host is registered (watchRegistration in host-lifecycle-startup.ts), or ends it.
type Ensure = "none" | "starting" | "alive" | "dead" | "ended"
type Supervisor = "none" | "starting" | "running" | "aborting" | "ended"
type Host = "none" | "running" | "ended"
type Stop = "none" | "proved" | "refused" | "done"
let ensure: Ensure = "none"
let supervisor: Supervisor = "none"
let host: Host = "none"
let registered = false
let reported = false
let expectsReport = true
let stop: Stop = "none"
let pidReused = false
let stranger = false
let signaledReused = false
let second = false
export function start() {
  if (ensure !== "none") return
  ensure = "starting"
  supervisor = "starting"
  expectsReport = true
}
export function startOldEnsure() {
  if (ensure !== "none") return
  ensure = "starting"
  supervisor = "starting"
  expectsReport = false
}
export function reportPipeOpen() {
  if (ensure !== "starting") return
  ensure = "alive"
}
export function supervisorStartsChild() {
  if (supervisor !== "starting") return
  supervisor = "running"
  host = "running"
}
export function ensureKilled() {
  if (ensure !== "starting" && ensure !== "alive") return
  ensure = "dead"
  if (expectsReport && !reported && (supervisor === "starting" || supervisor === "running")) {
    supervisor = "aborting"
  }
}
export function writeRegistration() {
  if (ensure !== "alive" || host !== "running" || registered) return
  if (supervisor !== "starting" && supervisor !== "running") return
  registered = true
}
export function sendReport() {
  if (ensure !== "alive" || !expectsReport || !registered || reported) return
  reported = true
}
export function ensureEnds() {
  if (ensure !== "alive") return
  if (!expectsReport && !registered) return
  if (expectsReport && !reported) return
  ensure = "ended"
}
export function supervisorAborts() {
  if (supervisor !== "aborting") return
  host = "ended"
  supervisor = "ended"
}
export function requestStop() {
  if (supervisor !== "running" || host !== "running" || stop !== "none") return
  stop = registered ? "proved" : "refused"
}
export function finishProvedStop() {
  if (stop !== "proved") return
  stop = "done"
  host = "ended"
  supervisor = "ended"
}
export function childEndsByItself() {
  if (host !== "running" || supervisor !== "running") return
  host = "ended"
  supervisor = "ended"
}
export function reusePid() {
  if (host !== "ended" || supervisor !== "ended" || pidReused) return
  pidReused = true
  stranger = true
}
export function refuseReusedStop() {
  if (!pidReused || !stranger || stop !== "none") return
  stop = "refused"
}
export function startSecondEnsure() {
  if (second || ensure !== "dead" || supervisor !== "ended" || host !== "ended") return
  second = true
  ensure = "starting"
  supervisor = "starting"
  registered = false
  reported = false
  expectsReport = true
  stop = "none"
}
export const noUnregisteredOrphan = () =>
  ensure !== "dead" || !expectsReport || (reported && registered) || supervisor === "aborting" || supervisor === "ended" || host !== "running"
export const noHostAfterSupervisorEnded = () => supervisor !== "ended" || host !== "running"
export const normalEnsureLeavesHost = () =>
  ensure !== "ended" || (registered && (!expectsReport || reported))
export const stopOnlyWhenProved = () => stop !== "proved" || registered
export const neverSignalReused = () => !signaledReused
