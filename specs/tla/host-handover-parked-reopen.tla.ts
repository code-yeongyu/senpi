// senpi#9943: a successor reads a handover-parked session while its predecessor still holds it.
// The predecessor holder record may carry host_instance, or be read without it when the record changed
// during its identity probe. Family is decided from the endpoint's own generations (pid + start time),
// never from the endpoint label. A family holder keeps the park for the session_path_in_use retry; a
// real standalone terminal still wins, and a reused pid is not family.
type Holder = "none" | "family" | "familyNoEndpoint" | "standalone" | "reused"
let holder: Holder = "none"
let park = "absent"
let probed = false
let retryReady = false
let everReleasedFamily = false

function ownFamily() {
  return holder === "family" || holder === "familyNoEndpoint"
}

export function predecessorParks(kind: Holder) {
  if (park !== "absent" || holder !== "none" || kind === "none") return
  park = "present"
  holder = kind
}

export function successorProbes() {
  if (park !== "present" || holder === "none" || probed) return
  probed = true
  if (ownFamily()) return
  park = "dropped"
}

export function predecessorLetsGo() {
  if (park !== "present" || !probed || !ownFamily()) return
  holder = "none"
  probed = false
  retryReady = true
  everReleasedFamily = true
}

export function successorRetries() {
  if (park !== "present" || !retryReady || holder !== "none") return
  park = "opened"
  retryReady = false
}

export const familyIsNeverStandalone = () =>
  park !== "dropped" || (holder !== "family" && holder !== "familyNoEndpoint")
export const standaloneStillWins = () => park !== "present" || !probed || holder !== "standalone"
export const reusedPidIsNotFamily = () => park !== "present" || !probed || holder !== "reused"
export const noOpenWithoutFamilyRelease = () => park !== "opened" || everReleasedFamily

