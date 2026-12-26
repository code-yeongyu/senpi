// The bundled shell gate on main: per arch a build job (signature update, Defender scan, upload), then an oracle and a
// git-free conformance leg. The run is accepted, and publishing may use its artifacts, only when every job is green.
// The signature update can fail on its own; that says nothing about the files, so it never stands in for the scan.
type Arch = "x64" | "arm64"
type Update = "ok" | "failed"
type Scan = "clean" | "detected" | "notRun"
type Facts = "known" | "missing"
type PathBash = "none" | "wslLauncher" | "other"
type Git = "absent" | "present"
type Cases = "full" | "short" | "failed"

let update = { x64: "pending", arm64: "pending" }
let scan = { x64: "pending", arm64: "pending" }
let facts = { x64: "pending", arm64: "pending" }
let build = { x64: "running", arm64: "running" }
let pathBash = { x64: "unchecked", arm64: "unchecked" }
let git = { x64: "unchecked", arm64: "unchecked" }
let preflight = { x64: "pending", arm64: "pending" }
let oracle = { x64: "pending", arm64: "pending" }
let gitFree = { x64: "pending", arm64: "pending" }
let accepted = false

export function updateSignatures(arch: Arch, outcome: Update) {
  if (update[arch] !== "pending") return
  update[arch] = outcome
}

export function runScan(arch: Arch, result: Scan, read: Facts) {
  if (update[arch] === "pending" || scan[arch] !== "pending") return
  scan[arch] = result
  facts[arch] = read
}

// A green build job is one that uploaded its artifact.
export function finishBuild(arch: Arch) {
  if (build[arch] !== "running" || scan[arch] === "pending") return
  build[arch] = scan[arch] === "clean" && facts[arch] === "known" ? "uploaded" : "failed"
}

export function runOracle(arch: Arch, cases: Cases) {
  if (build.x64 !== "uploaded" || build.arm64 !== "uploaded" || oracle[arch] !== "pending") return
  oracle[arch] = cases
}

export function checkMachine(arch: Arch, bash: PathBash, installed: Git) {
  if (build.x64 !== "uploaded" || build.arm64 !== "uploaded" || preflight[arch] !== "pending") return
  pathBash[arch] = bash
  git[arch] = installed
  preflight[arch] = bash !== "other" && installed === "absent" ? "passed" : "rejected"
}

export function runGitFree(arch: Arch, cases: Cases) {
  if (preflight[arch] !== "passed" || gitFree[arch] !== "pending") return
  gitFree[arch] = cases
}

export function accept() {
  if (oracle.x64 !== "full" || oracle.arm64 !== "full" || gitFree.x64 !== "full" || gitFree.arm64 !== "full") return
  accepted = true
}

const cleanScan = (arch: Arch) => scan[arch] === "clean" && facts[arch] === "known"
const fullLegs = (arch: Arch) => oracle[arch] === "full" && gitFree[arch] === "full"
const gitFreeMachine = (arch: Arch) => pathBash[arch] !== "other" && git[arch] === "absent"

// No accepted artifact without a clean scan on both arches and four full legs.
export const acceptedIsScannedAndConformed = () => !accepted || (cleanScan("x64") && cleanScan("arm64") && fullLegs("x64") && fullLegs("arm64"))
// A detection, a scan that did not run or an unknown engine or signature never reaches the upload.
export const uploadNeedsCleanScan = () => (build.x64 !== "uploaded" || cleanScan("x64")) && (build.arm64 !== "uploaded" || cleanScan("arm64"))
// A build job never ends on the update alone: the scan has always produced its own result by then.
export const scanAlwaysRuns = () => (build.x64 === "running" || scan.x64 !== "pending") && (build.arm64 === "running" || scan.arm64 !== "pending")
// The git-free cases only run on a machine without Git for Windows or a foreign bash.
export const gitFreeLegHasNoGit = () => (gitFree.x64 === "pending" || gitFreeMachine("x64")) && (gitFree.arm64 === "pending" || gitFreeMachine("arm64"))
// The preflight refuses a machine only for Git or a foreign bash, never for the WSL launcher Windows ships.
export const wslLauncherIsNotGit = () => (preflight.x64 !== "rejected" || !gitFreeMachine("x64")) && (preflight.arm64 !== "rejected" || !gitFreeMachine("arm64"))
