// Shell resolution on one machine, per caller. legacy() is senpi origin/main ad32ae6c40:
// tool = packages/coding-agent/src/utils/shell.ts getShellConfig, harness = packages/agent/src/harness/env/nodejs.ts,
// kernel = packages/senpi-codemode/src/extension/kernel-path-env.ts resolveKernelBash,
// config = packages/coding-agent/src/core/resolve-config-command.ts executeCommandOnce.
// next() adds the bundled shell. Each setup step chooses a group of machine facts; resolve runs both.
// "corrupt" is a bundled shell that is present but unusable: a wrong size, a missing file or a start the operating
// system refused. An unknown SENPI_WINDOWS_SHELL value is an explicit choice nobody can serve, so it answers as mode
// "bundled" with an unusable shell does. firstOption() is the way out that an error lists first (senpi#9159). It covers
// neither that value, whose error lists no options, nor a host that no bundled shell is built for.
// "wsl" is the WSL launcher when it has a distribution, or when nobody can tell; "wsl-empty" is one known to have none,
// so every command it is given fails (senpi#9497).
type Caller = "tool" | "harness" | "kernel" | "config"
type Platform = "win32" | "posix"
type PathState = "unset" | "ok" | "missing"
type Flag = "yes" | "no"
type PathBash = "none" | "real" | "wsl" | "wsl-empty"
type Bundled = "absent" | "ok" | "corrupt"
type Mode = "auto" | "bundled"

let phase = 0
let caller = "tool"
let platform = "posix"
let custom = "unset"
let override = "unset"
let gitBash = "no"
let pathBash = "none"
let bundled = "absent"
let mode = "auto"
let was = "pending"
let now = "pending"
let option = "none"
let starts = 0
let attempts = 0
let reports = 0
let finished = "no"

// What each caller does when it has no shell: the tool and the harness report an error, the kernel names
// nothing, a config command runs through the platform shell.
function nothing() {
  if (caller === "kernel") return "none"
  if (caller === "config") return "platform"
  return "error"
}

// The explicit path a caller honours: the kernel reads shellPath or else the override as one configured path,
// the harness reads only shellPath, a config command reads only the override. The kernel and a config command read
// theirs only on Windows: elsewhere the kernel names nothing and the command runs through the platform shell.
function explicit() {
  if (platform === "posix" && (caller === "kernel" || caller === "config")) return "unset"
  if (caller === "kernel") return custom !== "unset" ? custom : override
  if (caller === "harness") return custom
  if (caller === "config") return override
  return custom !== "unset" ? custom : override
}

function explicitName() {
  if (caller === "kernel") return "configured"
  if (caller === "tool" && custom === "unset") return "override"
  if (caller === "config") return "override"
  return "custom"
}

function installed(withBundled: boolean) {
  if (gitBash === "yes") return "git-bash"
  if (pathBash === "real") return "path-bash"
  if (pathBash === "wsl-empty" && withBundled && bundled === "ok") return "bundled"
  if ((pathBash === "wsl" || pathBash === "wsl-empty") && caller !== "kernel") return "wsl-bash"
  if (withBundled && bundled === "ok") return "bundled"
  return nothing()
}

function legacy() {
  const path = explicit()
  if (path === "ok") return explicitName()
  if (path === "missing") return nothing()
  if (platform === "posix") return caller === "kernel" ? "none" : caller === "config" ? "platform" : "system"
  return installed(false)
}

function next() {
  const path = explicit()
  if (path === "ok") return explicitName()
  if (path === "missing") return nothing()
  if (platform === "posix") return caller === "kernel" ? "none" : caller === "config" ? "platform" : "system"
  if (mode === "bundled") return bundled === "ok" ? "bundled" : "error"
  return installed(caller !== "config")
}

// A missing bundled shell is one reinstall away. An unusable one was probably blocked, and a reinstalled one would be
// blocked again, so Git comes first. A missing explicit path is reported by its name, without options.
function firstOption(answer: string) {
  if (answer !== "error" || explicit() !== "unset") return "none"
  return bundled === "absent" ? "reinstall" : "git"
}

// A caller asks the one shared locator only when nothing before the bundled shell answers, or only the WSL launcher does:
// whether that has a distribution matters only beside a usable bundled shell. The locator starts a
// present artifact to see whether the system allows it, once per process, and keeps the answer.
function locate() {
  if (explicit() !== "unset" || platform === "posix") return
  const own = installed(false)
  if (mode === "auto" && (caller === "config" || (own !== nothing() && own !== "wsl-bash"))) return
  if (bundled !== "absent" && starts === 0) starts++
}

// Choose independent facts separately so the checker need not try the entire Cartesian product
// at every state. The initial values are valid choices, so any setup can resolve immediately.
export function setup(who: Caller, p: Platform, m: Mode) {
  if (phase !== 0) return
  caller = who; platform = p; mode = m
  phase = 1
}

export function paths(c: PathState, o: PathState) {
  if (phase !== 1 || custom !== "unset" || override !== "unset") return
  custom = c; override = o
}

export function shells(g: Flag, b: PathBash, e: Bundled) {
  if (phase !== 1 || gitBash !== "no" || pathBash !== "none" || bundled !== "absent") return
  gitBash = g; pathBash = b; bundled = e
}

export function resolve() {
  if (phase !== 1) return
  was = legacy()
  now = next()
  option = firstOption(now)
  locate()
  phase = 2
}

// A config command resolves its shell again on each of its three tries. Without a usable answer it reports the
// failure and stops: it neither tries again nor runs through another shell.
export function attempt(succeeds: Flag) {
  if (phase !== 2 || caller !== "config" || finished === "yes") return
  locate()
  if (now === "error") {
    reports++
    finished = "yes"
    return
  }
  attempts++
  if (succeeds === "yes" || attempts === 3) finished = "yes"
}

const done = () => phase === 2
const broken = (answer: string) => answer === "error" || answer === "none" || (answer === "wsl-bash" && pathBash === "wsl-empty")
// A caller that gets a usable answer today gets the same one unless the user asked for the bundled shell.
export const workingSetupsUnchanged = () => !done() || mode !== "auto" || broken(was) || now === was
// A config command that runs through the platform shell today is never moved to bash on its own.
export const configNeverMovesOnItsOwn = () => !done() || caller !== "config" || mode !== "auto" || now === was
// A WSL launcher without a distribution never hides a usable bundled shell from a caller that may use it.
export const emptyLauncherNeverHidesBundled = () => !done() || pathBash !== "wsl-empty" || bundled !== "ok" || caller === "config" || now !== "wsl-bash"
// The bundled shell is a Windows-only answer.
export const bundledOnlyOnWindows = () => !done() || now !== "bundled" || platform === "win32"
// A damaged or missing artifact never runs.
export const onlyVerifiedArtifactRuns = () => !done() || now !== "bundled" || bundled === "ok"
// An explicit path wins or fails the way it does today; it never falls through to another shell.
export const explicitPathKeepsItsMeaning = () => !done() || explicit() === "unset" || now === was
// Asking for the bundled shell gives it or an error for every caller; never a different shell, never silence.
export const explicitModeIsHonest = () => !done() || mode !== "bundled" || explicit() !== "unset" || platform !== "win32" || now === (bundled === "ok" ? "bundled" : "error")
// In auto mode the tool and the harness report an error only when the machine has no shell at all.
export const errorOnlyWithoutAnyShell = () => !done() || mode !== "auto" || explicit() !== "unset" || now !== "error" || (platform === "win32" && gitBash === "no" && pathBash === "none" && bundled !== "ok")
const noShell = () => done() && now === "error" && explicit() === "unset"
// Without a bundled shell the error starts with the reinstall that brings it back.
export const missingShellIsReinstalledFirst = () => !noShell() || bundled !== "absent" || option === "reinstall"
// With one that cannot run the error starts with another shell.
export const unusableShellIsReplacedFirst = () => !noShell() || bundled !== "corrupt" || option === "git"
// The bundled shell is started as a probe at most once per process, however often a shell is resolved.
export const startProbedOnce = () => starts <= 1
// A config command whose explicit shell is unavailable starts nothing.
export const unavailableShellRunsNothing = () => now !== "error" || attempts === 0
// That failure is reported exactly once.
export const unavailableShellReportedOnce = () => reports <= 1 && (finished === "no" || now !== "error" || reports === 1)
