// Shell resolution on one machine, per caller. legacy() is senpi origin/main ad32ae6c40:
// tool = packages/coding-agent/src/utils/shell.ts getShellConfig, harness = packages/agent/src/harness/env/nodejs.ts,
// kernel = packages/senpi-codemode/src/extension/kernel-path-env.ts resolveKernelBash,
// config = packages/coding-agent/src/core/resolve-config-command.ts executeCommandOnce.
// next() adds the bundled shell. A real bash of the machine comes before it, until a program left with `&` survives its
// command in it (senpi#10133). The WSL launcher comes after it in auto mode and before it in installed mode. Each setup step chooses a group of machine facts; resolve runs both.
// "corrupt" is a bundled shell that is present but unusable: a wrong size, content that does not match the pin, a missing
// file or a start the operating system refused. An unknown SENPI_WINDOWS_SHELL value is an explicit choice nobody can serve, so it answers as mode
// "bundled" with an unusable shell does. firstOption() is the way out that an error lists first (senpi#9159). It covers
// neither that value, whose error lists no options, nor a host that no bundled shell is built for.
// "wsl" is the WSL launcher when it has a distribution, or when nobody can tell; "wsl-empty" is one known to have none,
// so every command it is given fails (senpi#9497); "wsl-broken" is a registered launcher whose distribution fails when it
// runs. A registered "wsl-broken" launcher is kept first like "wsl", and its failure names the bundled shell when one is
// usable (finding 8). pathBash is the first match `where` lists; shells() adds later matches, including the Store's
// WindowsApps bash.exe alias, another WSL launcher (finding 9).
// A refused start is not kept: a good start answer is cached for the process, while a refusal is probed again on the
// next command, since security software can allow the file while senpi runs (finding 16).
type Caller = "tool" | "harness" | "kernel" | "config"
type Platform = "win32" | "posix"
type PathState = "unset" | "ok" | "missing"
type Flag = "yes" | "no"
type PathBash = "none" | "real" | "wsl" | "wsl-empty" | "wsl-broken"
type PathMore = "none" | "real" | "alias" | "alias-real"
type Bundled = "absent" | "ok" | "corrupt"
type Mode = "auto" | "installed" | "bundled"

let phase = 0
let caller = "tool"
let platform = "posix"
let custom = "unset"
let override = "unset"
let gitBash = "no"
let pathBash = "none"
let pathMore = "none"
let bundled = "absent"
let mode = "auto"
let was = "pending"
let now = "pending"
let option = "none"
let starts = 0
let okProbes = 0
let cached = "none"
let refused = "no"
let allowed = "no"
let ranAfterAllow = "no"
let commands = 0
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

// The bash.exe the PATH lookup runs. `where` can list several: a real bash later on PATH wins over the WSL launcher
// (and the Store's WindowsApps alias, which is one too); with only launchers, the first one is the fallback.
function pathMatch() {
  if (pathBash === "real") return "real"
  if (pathBash === "none") return "none"
  if (pathMore === "real" || pathMore === "alias-real") return "real"
  return pathBash
}

// A bundled shell whose start was allowed is usable; a refusal cached for the process would stand in its way.
function startUsable() {
  return bundled === "ok" && cached !== "blocked"
}

function installed(withBundled: boolean) {
  const onPath = pathMatch()
  if (gitBash === "yes") return "git-bash"
  if (onPath === "real") return "path-bash"
  if (withBundled && mode === "auto" && startUsable()) return "bundled"
  if (onPath === "wsl-empty" && withBundled && startUsable()) return "bundled"
  if (onPath === "wsl-empty" && caller === "config") return "wsl-bash"
  if ((onPath === "wsl" || onPath === "wsl-broken") && caller !== "kernel") return "wsl-bash"
  if (withBundled && startUsable()) return "bundled"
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
  if (platform === "posix") return caller === "kernel" ? "none" : caller === "config" ? "platform" : startUsable() ? "bundled" : "system"
  if (mode === "bundled") return bundled === "ok" ? "bundled" : "error"
  return installed(caller !== "config")
}

// A missing bundled shell is one reinstall away. An unusable one was probably blocked, and a reinstalled one would be
// blocked again, so Git comes first. A missing explicit path is reported by its name, without options.
function firstOption(answer: string) {
  if (answer !== "error" || explicit() !== "unset") return "none"
  return bundled === "absent" ? "reinstall" : "git"
}

// A caller asks the one shared locator only when no real bash of the machine answers. The WSL launcher does not count:
// it comes after the bundled shell, or matters only beside a usable one. A config command asks only when told to use that shell. The locator starts a present artifact to
// see whether the system allows it. A good answer is kept for the process; a refused start is probed again on the next
// command, since security software can allow the file while senpi runs.
function locate() {
  if (explicit() !== "unset") return
  const own = installed(false)
  if ((mode !== "bundled" || platform === "posix") && caller === "config") return
  if (caller === "kernel" && platform === "posix") return
  if (platform === "win32" && mode !== "bundled" && own !== nothing() && own !== "wsl-bash") return
  if ((bundled === "ok" || bundled === "corrupt") && cached === "none") {
    starts++
    if (bundled === "ok") {
      cached = "ok"
      okProbes++
    } else {
      refused = "yes"
    }
  }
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
  if (gitBash !== "no" || pathBash !== "none" || bundled !== "absent") return // The paths come first, then the shells.
  custom = c; override = o
}

// `where` can list more than one bash.exe: the WSL launcher first, then the Store's WindowsApps alias (another WSL
// launcher) and a real bash later on PATH. m picks those later matches.
export function shells(g: Flag, b: PathBash, e: Bundled, m: PathMore) {
  if (phase !== 1 || gitBash !== "no" || pathBash !== "none" || bundled !== "absent") return
  if (m !== "none" && b !== "wsl" && b !== "wsl-empty") return
  // Outside Windows and with an explicit path nobody looks at the machine's shells. One machine with all of them shows
  // that; every combination would only make the check seven times as long.
  const looksAtNone = platform === "posix" || explicit() !== "unset"
  if (looksAtNone && !(g === "yes" && b === "real" && e === "ok")) return
  gitBash = g; pathBash = b; bundled = e; pathMore = m
}

// When the WSL launcher itself fails and a usable bundled shell can replace it, the error names SENPI_WINDOWS_SHELL=bundled;
// a working WSL and every other answer name nothing.
function failureWayOut() {
  if (now !== "wsl-bash" || pathMatch() !== "wsl-broken" || caller === "config") return "none"
  return bundled === "ok" ? "bundled" : "none"
}

export function resolve() {
  if (phase !== 1) return
  was = legacy()
  locate()
  now = next()
  option = firstOption(now)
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

// A later command (at most one is modelled) resolves the shell again. When the user allowed the refused bundled shell
// before it, that shell is allowed now and this command uses it. A good start answer is kept; a refusal is probed again.
export function command(allows: Flag) {
  if (phase !== 2 || caller === "config" || commands >= 1) return
  if (allows === "yes" && refused !== "yes") return
  commands++
  if (allows === "yes") {
    bundled = "ok"
    allowed = "yes"
  }
  locate()
  now = next()
  option = firstOption(now)
  if (allowed === "yes") ranAfterAllow = "yes"
}

const done = () => phase === 2
const broken = (answer: string) => answer === "error" || answer === "none" || (answer === "wsl-bash" && pathMatch() === "wsl-empty")
// The user's setting for a bash of the machine gives the answer from before the bundled shell came first.
export const workingSetupsUnchanged = () => !done() || platform === "posix" || mode !== "installed" || broken(was) || now === was
const mayBundle = () => done() && explicit() === "unset" && caller !== "config" && (platform === "win32" || caller !== "kernel")
const hasRealBash = () => gitBash === "yes" || pathMatch() === "real"
// Where the bundled shell comes first without a setting. The three modes are Windows settings, and there a real bash of
// the machine is before it.
const ownFirst = () => platform === "posix" || (mode === "auto" && !hasRealBash())
// After the user allows a refused bundled shell, the next command uses it.
const allowedIsUsed = () => done() && allowed === "yes" && ranAfterAllow === "yes" && mayBundle() && (ownFirst() || (mode === "installed" && gitBash === "no" && (pathMatch() === "none" || pathMatch() === "wsl-empty"))) && bundled === "ok"
export const allowedShellIsUsed = () => !allowedIsUsed() || now === "bundled"
// Without a setting the bundled shell runs wherever it can and comes first, on Windows also beside WSL.
export const bundledRunsFirst = () => !mayBundle() || !ownFirst() || bundled !== "ok" || now === "bundled"
// On Windows a real bash of the machine runs before it.
export const realBashRunsFirst = () => !mayBundle() || platform === "posix" || mode !== "auto" || !hasRealBash() || now === was
// When it cannot, a caller gets the shell of the machine that it had before.
export const installedIsTheWayOut = () => !mayBundle() || !ownFirst() || bundled === "ok" || broken(was) || now === was
// A config command that runs through the platform shell today is never moved to bash on its own.
export const configNeverMovesOnItsOwn = () => !done() || caller !== "config" || mode === "bundled" || now === was
// A WSL launcher without a distribution never hides a usable bundled shell from a caller that may use it.
export const emptyLauncherNeverHidesBundled = () => !done() || pathMatch() !== "wsl-empty" || bundled !== "ok" || caller === "config" || now !== "wsl-bash"
// A known-empty WSL launcher counts as no shell: with a broken bundle the caller that reports errors gets the
// recovery error, with Git first for a corrupt bundle and a reinstall first for a missing one, never the launcher.
const recoveryError = () => now === "error" && option === (bundled === "absent" ? "reinstall" : "git")
export const emptyLauncherNeverRuns = () => !done() || platform !== "win32" || caller === "config" || caller === "kernel" || pathMatch() !== "wsl-empty" || bundled === "ok" || gitBash === "yes" || explicit() !== "unset" || mode === "bundled" || recoveryError()
// Several `where` matches: a real bash later on PATH beats the WSL launcher (and the Store alias) listed before it.
export const laterBashBeatsLauncher = () => !done() || platform !== "win32" || explicit() !== "unset" || gitBash !== "no" || mode === "bundled" || (pathMore !== "real" && pathMore !== "alias-real") || now === "path-bash"
// The Store's WindowsApps bash.exe alias is a WSL launcher, not a real bash: with only launchers on PATH the answer
// never becomes the PATH bash.
export const aliasIsNotRealBash = () => !done() || platform !== "win32" || explicit() !== "unset" || gitBash !== "no" || mode === "bundled" || pathMore !== "alias" || now !== "path-bash"
// Outside Windows an eval cell and a config command keep the shell they have.
export const bundledOnlyWhereAsked = () => !done() || now !== "bundled" || platform === "win32" || (caller !== "kernel" && caller !== "config")
// A damaged or missing artifact never runs.
export const onlyVerifiedArtifactRuns = () => !done() || now !== "bundled" || bundled === "ok"
// An explicit path wins or fails the way it does today; it never falls through to another shell.
export const explicitPathKeepsItsMeaning = () => !done() || explicit() === "unset" || now === was
// Asking for the bundled shell gives it or an error for every caller; never a different shell, never silence.
export const explicitModeIsHonest = () => !done() || mode !== "bundled" || explicit() !== "unset" || platform !== "win32" || now === (bundled === "ok" ? "bundled" : "error")
// Unless only the bundled shell is allowed, the tool and the harness report an error only on a machine without any shell.
export const errorOnlyWithoutAnyShell = () => !done() || mode === "bundled" || explicit() !== "unset" || now !== "error" || (platform === "win32" && gitBash === "no" && (pathMatch() === "none" || pathMatch() === "wsl-empty") && !startUsable())
const noShell = () => done() && now === "error" && explicit() === "unset"
// Without a bundled shell the error starts with the reinstall that brings it back.
export const missingShellIsReinstalledFirst = () => !noShell() || bundled !== "absent" || option === "reinstall"
// With one that cannot run the error starts with another shell.
export const unusableShellIsReplacedFirst = () => !noShell() || bundled !== "corrupt" || option === "git"
// A good start answer is probed once per process; a refused start is probed again on the next command.
export const startProbedOnce = () => okProbes <= 1
// A registered but broken WSL launcher is kept first; when it fails beside a usable bundled shell, the error names it.
export const brokenWslFailureNamesBundled = () => !done() || platform !== "win32" || caller === "config" || pathMatch() !== "wsl-broken" || now !== "wsl-bash" || failureWayOut() === (bundled === "ok" ? "bundled" : "none")
// A config command whose explicit shell is unavailable starts nothing.
export const unavailableShellRunsNothing = () => now !== "error" || attempts === 0
// That failure is reported exactly once.
export const unavailableShellReportedOnce = () => reports <= 1 && (finished === "no" || now !== "error" || reports === 1)
