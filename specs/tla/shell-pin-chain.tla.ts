// Release chain for the bundled shell: upstream tag -> one shell-prebuild run builds, uploads and tests both Windows
// arches -> publish-npm.yml publishes that run's bytes -> the promotion PR records them in the pin -> senpi release.
// The upstream tag can be moved; the pin records a commit.
//
// In the repository: pinned and version = `candidate` in native/shell/pin.json; publish = the artifact upload;
// conform = the conformance jobs; reserveName = the `0.0.0-reserve.0` placeholder; dispatch = a publish-npm.yml
// dispatch with shell_run_id, admitted by scripts/shell-release-guard.mjs; npmPublish = one `npm publish` that its
// shell-release job had accepted; scanPasses, scanHolds and scanBlocks = npm's publish-time scan, which
// scripts/shell-availability.mjs waits for without publishing; verifyPublished and the commit check in mergePin =
// scripts/shell-artifact-verify.mjs, run by shell-pin-verify.yml on the promotion PR.
type Arch = "x64" | "arm64"
type Commit = "a" | "b"
type Run = "first" | "second"
type Mode = "dry" | "live"

let tagAt = "a"
let pinned = "a"
let moves = 0

// The newest prebuild run. Two runs of one commit give different bytes, so npm's bytes are named by their run.
let run = "first"
let built = { x64: "none", arm64: "none" }
let published = { x64: "none", arm64: "none" }
// The commit each run was green on, and the candidate version it was built for.
let green = { first: "none", second: "none" }
let madeFor = { first: 1, second: 0 }

let version = 1
let named = { x64: false, arm64: false }
let publisher = "idle"
let picked = "none"
let wentLive = false
let sent = { x64: false, arm64: false }
// The run whose bytes npm accepted at the current version, how often it did, and what the scan made of them. npm answers
// 404 for every scan state but "available", so a 404 says nothing about whether the version was published.
let npm = { x64: "none", arm64: "none" }
let accepted = { x64: 0, arm64: 0 }
let scan = { x64: "none", arm64: "none" }
let droppedPending = false

let verified = false
let promoted = "none"
let released = false

export function upstreamMovesTag(to: Commit) {
  if (moves >= 2 || to === tagAt) return
  tagAt = to
  moves++
}

function startRun() {
  run = "second"
  madeFor.second = version
  built = { x64: "none", arm64: "none" }
  published = { x64: "none", arm64: "none" }
}

export function rebuild() {
  if (run === "second" || promoted !== "none") return
  startRun()
}

export function build(arch: Arch) {
  if (built[arch] !== "none") return
  built[arch] = pinned
}

export function publish(arch: Arch) {
  if (built[arch] === "none") return
  published[arch] = built[arch]
}

export function conform() {
  if (published.x64 === "none" || published.arm64 === "none") return
  if (published.x64 !== published.arm64 || published.x64 !== pinned) return
  green[run] = published.x64
}

export function reserveName(arch: Arch) {
  named[arch] = true
}

// The dispatches share one concurrency group, so one publisher runs at a time.
export function dispatch(from: Run, mode: Mode) {
  if (publisher !== "idle") return
  if (green[from] === "none") return
  if (madeFor[from] !== version) return
  if (!named.x64 || !named.arm64) return
  if (npm.x64 !== "none" || npm.arm64 !== "none") return
  publisher = mode
  picked = from
  sent = { x64: false, arm64: false }
  if (mode === "live") wentLive = true
}

export function finishDryRun() {
  if (publisher !== "dry") return
  publisher = "idle"
}

export function npmPublish(arch: Arch) {
  if (publisher !== "live" || sent[arch]) return
  sent[arch] = true
  npm[arch] = picked
  accepted[arch]++
  scan[arch] = "scanning"
  if (sent.x64 && sent.arm64) publisher = "idle"
}

// The publisher stops at the first failed `npm publish`, before or after the other arch went out.
export function npmPublishFails() {
  if (publisher !== "live") return
  publisher = "idle"
}

export function scanPasses(arch: Arch) {
  if (scan[arch] !== "scanning" && scan[arch] !== "held") return
  scan[arch] = "available"
}

// A manual review ends in scanPasses or scanBlocks.
export function scanHolds(arch: Arch) {
  if (scan[arch] !== "scanning") return
  scan[arch] = "held"
}

export function scanBlocks(arch: Arch) {
  if (scan[arch] !== "scanning" && scan[arch] !== "held") return
  scan[arch] = "blocked"
}

const onlyOneAccepted = () => (npm.x64 === "none") !== (npm.arm64 === "none")
const oneBlocked = () => scan.x64 === "blocked" || scan.arm64 === "blocked"

// A version with one accepted arch or a blocked one is abandoned. Its bytes stay with npm, and the next candidate has
// the next version, a new prebuild run and nothing on npm. A held version is still pending.
export function nextVersion() {
  if (publisher !== "idle" || run === "second") return
  if (!onlyOneAccepted() && !oneBlocked()) return
  if (npm.x64 !== "none" && npm.arm64 !== "none" && scan.x64 !== "blocked" && scan.arm64 !== "blocked") droppedPending = true
  version++
  npm = { x64: "none", arm64: "none" }
  accepted = { x64: 0, arm64: 0 }
  scan = { x64: "none", arm64: "none" }
  startRun()
}

const npmRun = (arch: Arch) => (npm[arch] === "first" ? "first" : "second")
const testedOn = (arch: Arch) => (npm[arch] === "none" ? "none" : green[npmRun(arch)])

export function verifyPublished() {
  if (scan.x64 !== "available" || scan.arm64 !== "available") return
  verified = true
}

// The promotion PR writes a commit into the pin's published record.
export function mergePin(commit: Commit) {
  if (promoted !== "none" || !verified) return
  const conformedOn = testedOn("x64")
  if (commit !== conformedOn) return
  promoted = commit
}

export function release() {
  if (promoted === "none" || released) return
  released = true
}

// Every uploaded arch of one run comes from one commit, and it is the pinned one.
export const publishedMatchesPin = () => (published.x64 === "none" || published.x64 === pinned) && (published.arm64 === "none" || published.arm64 === pinned)
// Every program on npm is the bytes of a run whose conformance jobs passed.
export const npmBytesWereTested = () => (npm.x64 === "none" || testedOn("x64") !== "none") && (npm.arm64 === "none" || testedOn("arm64") !== "none")
// Those bytes were built for the version they carry.
export const npmBytesMatchVersion = () => (npm.x64 === "none" || madeFor[npmRun("x64")] === version) && (npm.arm64 === "none" || madeFor[npmRun("arm64")] === version)
// Both arches of one version come from one run, even when an attempt failed half-way.
export const versionIsOneRun = () => npm.x64 === "none" || npm.arm64 === "none" || npm.x64 === npm.arm64
// npm accepts the trusted publisher only for a name that exists.
export const placeholderComesFirst = () => (npm.x64 === "none" || named.x64) && (npm.arm64 === "none" || named.arm64)
// A dry run leaves npm as it was.
export const dryRunPublishesNothing = () => wentLive || (npm.x64 === "none" && npm.arm64 === "none")
// npm accepts each arch of a version once, however long it answers 404.
export const publishedOnce = () => accepted.x64 <= 1 && accepted.arm64 <= 1
// A version whose arches were both accepted and not blocked is waited for, not replaced.
export const pendingVersionIsKept = () => !droppedPending
// The pin moves only after the registry's bytes were checked against it.
export const promotionIsVerified = () => promoted === "none" || verified
// Neither a scanning, a held nor a blocked arch can be promoted.
export const promotionNeedsBothAvailable = () => promoted === "none" || (scan.x64 === "available" && scan.arm64 === "available")
// The commit the promotion records is the commit that was built, tested and published.
export const promotionRecordsTestedCommit = () => promoted === "none" || (promoted === testedOn("x64") && promoted === testedOn("arm64"))
// A release ships both arches from the recorded commit.
export const releaseIsWhole = () => !released || (promoted !== "none" && testedOn("x64") === promoted && testedOn("arm64") === promoted)
