// How the published shell packages reach a user: the promotion PR -> an npm install of senpi, or a standalone archive ->
// a later upgrade of the package while one of its shells runs. shell-pin-chain.tla.ts covers everything before npm.
//
// In the repository: promote = the PR that writes `published` in native/shell/pin.json and both optional dependencies;
// editDependency = a later PR that touches only packages/coding-agent/package.json or a lockfile; stage and
// verifyArchive = scripts/stage-bundled-shell.mjs without and with --verify, as scripts/build-binaries.sh calls them;
// startShell to retry = one UPGRADE row of scripts/shell-install-matrix.mjs.
//
// Bytes are named by what the pin says about them: "pinned" is the record's bytes, "changed" is anything else.
type Bytes = "pinned" | "changed"
type Leftover = "none" | "changed"
type Platform = "windows" | "posix"
type Exit = "ok" | "failed"
type OnDisk = "old" | "new" | "broken"

// What npm serves at the version the promotion records. npm never replaces a version's bytes.
let npm = "none"
let promoted = false
// The shell version senpi depends on: none, the pin's, or another one.
let dependency = "none"
let installed = "none"

let platform = "posix"
let build = "idle"
let pinAtBuild = false
let archive = "none"
let tampered = false

let shell = "none"
let onDisk = "none"
let startedBeside = false
let first = "none"
let aliveAfterFirst = "unknown"
let second = "none"
let row = "none"

export function npmPublishes(bytes: Bytes) {
  if (npm !== "none") return
  npm = bytes
}

export function promote() {
  if (promoted || npm !== "pinned") return
  promoted = true
  dependency = "pinned"
}

export function editDependency(version: "none" | "pinned" | "other") {
  if (version !== (promoted ? "pinned" : "none")) return
  dependency = version
}

// Another version is not in the record, so nothing vouches for its bytes.
export function install() {
  if (installed !== "none") return
  if (dependency === "none") return
  installed = dependency === "pinned" ? npm : "changed"
}

// A build reads the pin of its own checkout. The output directory may hold an earlier build's files.
export function startBuild(on: Platform, leftover: Leftover) {
  if (build !== "idle") return
  platform = on
  pinAtBuild = promoted
  archive = leftover
  tampered = leftover !== "none"
  build = "staging"
}

export function stage(downloaded: Bytes) {
  if (build !== "staging") return
  build = "archived"
  if (platform === "posix" || !pinAtBuild) return
  if (downloaded !== "pinned") {
    tampered = true
    build = "failed"
    return
  }
  archive = downloaded
  tampered = false
}

export function damageArchive() {
  if (build !== "archived" || archive === "none") return
  archive = "changed"
  tampered = true
}

const expectedInArchive = () => (platform === "windows" && pinAtBuild ? "pinned" : "none")

export function verifyArchive() {
  if (build !== "archived") return
  build = archive === expectedInArchive() ? "shipped" : "failed"
}

export function nextBuild() {
  if (build !== "shipped" && build !== "failed") return
  build = "idle"
}

export function startShell() {
  if (installed !== "pinned" || shell !== "none") return
  shell = "starting"
  onDisk = "old"
}

export function childAppears() {
  if (shell !== "starting") return
  shell = "running"
}

// An installer can end the shell it finds in its way, and the shell can end by itself.
export function shellEnds() {
  if (shell !== "running") return
  shell = "ended"
}

// The installer's exit code says nothing certain about the files it leaves.
export function installNext(exit: Exit, left: OnDisk) {
  if (shell !== "running" || first !== "none") return
  startedBeside = shell === "running"
  first = exit
  onDisk = left
}

export function observe() {
  if (first === "none" || aliveAfterFirst !== "unknown") return
  aliveAfterFirst = shell === "running" ? "yes" : "no"
  if (first === "ok") row = onDisk === "new" ? "passed" : "failed"
  else if (aliveAfterFirst === "no") row = "failed"
}

export function endShell() {
  if (aliveAfterFirst === "unknown" || row !== "none") return
  if (shell === "running") shell = "ended"
}

export function retry(exit: Exit, left: OnDisk) {
  if (aliveAfterFirst === "unknown" || row !== "none") return
  if (shell !== "ended") return
  second = exit
  onDisk = left
  row = exit === "ok" && left === "new" ? "passed" : "failed"
}

// An install carries the bytes the pin records, or no shell.
export const installMatchesPin = () => installed === "none" || (promoted && installed === "pinned")
// An archive carries the pinned bytes when its checkout publishes a shell for its platform, and otherwise no shell.
export const shippedArchiveMatchesPin = () => build !== "shipped" || archive === expectedInArchive()
// A release keeps working before the first publication: only wrong bytes stop a build.
export const untamperedBuildShips = () => build !== "failed" || tampered
// Each row measures an upgrade that began while a shell of the old version ran.
export const upgradeBeganBesideShell = () => first === "none" || startedBeside
// A passed row left the new version on disk, whatever the installer reported.
export const passedUpgradeIsInstalled = () => row !== "passed" || onDisk === "new"
// A failed install is only acceptable when the shell the user was running survived it.
export const failedInstallKeptShell = () => row !== "passed" || first === "ok" || aliveAfterFirst === "yes"
// The second attempt runs with the old shell gone, so its result says that ending the shell is enough.
export const retryNeedsNoShell = () => second === "none" || shell === "ended"
