// #9254: parent launch and runtime-snapshot prepare-child lifetime binding.
// Catchable endings (SIGINT/SIGTERM/SIGHUP) close the pipe, kill the child, and
// join its exit before the parent exits. Uncatchable parent SIGKILL closes the
// inherited lifetime pipe / delivers PR_SET_PDEATHSIG(SIGKILL) asynchronously;
// the out-of-loop watchdog kills an armed/writing child and the ppid re-check
// closes the spawn-to-arm race without any post-death writes.
type ParentState = "running" | "joiningChild" | "exitedCatchable" | "sigkilled"
type ChildState = "spawning" | "armed" | "writing" | "exited"

let parent: ParentState = "running"
let child: ChildState = "spawning"
let pipeClosed = false
let postDeathWrites = 0

export function childArmsLifetimeWatch() {
	if (child !== "spawning") return
	// Re-check ppid immediately after arming PR_SET_PDEATHSIG / lifetime pipe watchdog:
	// if parent already died (pipeClosed or exited), exit immediately without writing.
	if (pipeClosed || parent === "sigkilled" || parent === "exitedCatchable") {
		child = "exited"
		return
	}
	child = "armed"
}

export function childStartsWrite() {
	if (child !== "armed" || pipeClosed) return
	if (parent === "sigkilled" || parent === "exitedCatchable") {
		postDeathWrites += 1
		return
	}
	child = "writing"
}

export function childFinishesNormally() {
	if (child !== "armed" && child !== "writing") return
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
	// Kernel closes inherited pipe write end; child termination happens asynchronously in watchdogKillsChild.
	parent = "sigkilled"
	pipeClosed = true
}

export function watchdogKillsChild() {
	if (!pipeClosed || child === "exited" || child === "spawning") return
	child = "exited"
}

export function invariant_catchableExitReapsChildFirst() {
	return parent !== "exitedCatchable" || child === "exited"
}

export function invariant_noPostDeathWrites() {
	return postDeathWrites === 0
}
