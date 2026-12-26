// #9254, #9418: parent launch and runtime-snapshot prepare-child lifetime binding.
// Catchable endings (SIGINT/SIGTERM/SIGHUP) close the pipe, kill the child, and
// join its exit before the parent exits. Uncatchable parent SIGKILL closes the
// inherited lifetime pipe, and the out-of-loop watchdog kills the child after it.
// Under Node the child blocks until that watchdog is armed, re-checks its parent
// and only then works; a watchdog that does not arm ends it without any work.
// Excluded: the time an armed watchdog needs to act, in which a write that is
// already under way can still finish.
type ParentState = "running" | "joiningChild" | "exitedCatchable" | "sigkilled"
type ChildState = "spawning" | "arming" | "working" | "exited"

let parent: ParentState = "running"
let child: ChildState = "spawning"
let pipeClosed = false
let watchdogArmed = false
let startedAfterParentDeath = false

export function childChecksParent() {
	if (child !== "spawning") return
	child = pipeClosed ? "exited" : "arming"
}

export function watchdogPollsPipe() {
	if (child !== "arming" || watchdogArmed) return
	// The first poll sees an EOF that is already there and kills the blocked child instead of reporting armed.
	if (pipeClosed) {
		child = "exited"
		return
	}
	watchdogArmed = true
}

export function childGivesUpUnarmed() {
	if (child !== "arming" || watchdogArmed) return
	child = "exited"
}

export function childStartsWork() {
	if (child !== "arming" || !watchdogArmed) return
	// Re-check ppid once the watchdog is armed.
	if (parent === "sigkilled") {
		child = "exited"
		return
	}
	startedAfterParentDeath = pipeClosed && parent === "sigkilled"
	child = "working"
}

export function childFinishesNormally() {
	if (child !== "working") return
	child = "exited"
}

export function parentReceivesCatchableSignal() {
	if (parent !== "running") return
	parent = "joiningChild"
	pipeClosed = true
}

export function childKilledByCatchableSignal() {
	if (parent !== "joiningChild" || !pipeClosed || child === "exited") return
	child = "exited"
}

export function parentExitsAfterJoin() {
	if (parent !== "joiningChild" || child !== "exited") return
	parent = "exitedCatchable"
}

export function parentSigkilled() {
	if (parent !== "running" && parent !== "joiningChild") return
	// Kernel closes the inherited pipe's write end; the child ends asynchronously in watchdogKillsChild.
	parent = "sigkilled"
	pipeClosed = true
}

export function watchdogKillsChild() {
	if (!pipeClosed || !watchdogArmed || child === "exited") return
	child = "exited"
}

export function invariant_catchableExitReapsChildFirst() {
	return parent !== "exitedCatchable" || child === "exited"
}

export function invariant_workNeedsArmedWatchdog() {
	return child !== "working" || watchdogArmed
}

export function invariant_noWorkStartsAfterParentDeath() {
	return !startedAfterParentDeath
}
