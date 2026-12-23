// One pull request from its diff to the merge: ci-prompt-eq-scope.mjs decides whether the diff reaches the bundled Windows
// shell, ci.yml starts the proof on both architectures, and the "Check and test" fan-in admits the merge. The selection
// can get lost on its own, and GitHub can skip a job its condition selected, so the fan-in never trusts the job.
type Diff = "unrelated" | "otherLockEntry" | "shellLockEntry" | "shellFile" | "workflow"
type Written = "kept" | "lost"
type Arch = "x64" | "arm64"
type Run = "passed" | "failed"

let diff = "none"
let full = false
let selected = "undecided"
let proof = "waiting"
let result = { x64: "none", arm64: "none" }
let merged = false

export function open(change: Diff) {
  if (diff !== "none") return
  diff = change
}

export function select(written: Written) {
  if (diff === "none" || selected !== "undecided") return
  full = diff === "workflow"
  const reaches = diff === "shellFile" || diff === "shellLockEntry"
  selected = written === "lost" ? "missing" : reaches ? "true" : "false"
}

export function schedule() {
  if (selected === "undecided" || proof !== "waiting") return
  proof = full || selected !== "false" ? "running" : "skipped"
}

export function drop() {
  if (selected === "undecided" || proof !== "waiting") return
  proof = "dropped"
}

export function finish(arch: Arch, run: Run) {
  if (proof !== "running" || result[arch] !== "none") return
  result[arch] = run
}

export function merge() {
  if (proof === "waiting") return
  const passed = result.x64 === "passed" && result.arm64 === "passed"
  const maySkip = !full && selected === "false"
  if (!passed && (proof === "running" || !maySkip)) return
  merged = true
}

const proven = () => result.x64 === "passed" && result.arm64 === "passed"

// Without a decision nobody knows what the diff reaches, so the merge needs the proof.
export const mergedWithoutDecisionIsProven = () => !merged || selected !== "missing" || proven()
// A merge implies the proof passed on both architectures whenever the diff reaches the shell.
export const mergedShellChangeIsProven = () => !merged || (diff !== "shellFile" && diff !== "shellLockEntry") || proven()
// The full set, which a workflow change runs, never merges without the proof.
export const mergedFullSetIsProven = () => !merged || diff !== "workflow" || proven()
// A decided diff that cannot reach the shell starts no Windows job.
export const unrelatedStartsNoWindows = () => proof !== "running" || selected === "missing" || (diff !== "unrelated" && diff !== "otherLockEntry")
// The job's own condition leaves out only what the fan-in accepts as skipped, so no pull request waits for a proof that never starts.
export const conditionSkipsOnlyUnselected = () => proof !== "skipped" || (!full && selected === "false")
