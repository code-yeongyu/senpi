// #9254: parent launch and runtime-snapshot prepare-child lifetime binding.
// Catchable endings (SIGINT/SIGTERM/SIGHUP) kill and join the child before the
// parent exits; uncatchable parent SIGKILL closes the inherited lifetime pipe /
// delivers PR_SET_PDEATHSIG(SIGKILL) and the child re-checks ppid after arming.
type ParentState = "running" | "joiningChild" | "exitedCatchable" | "sigkilled"
type ChildState = "spawning" | "armed" | "writing" | "exited"

let parent: ParentState = "running"
let child: ChildState = "spawning"
let pipeClosed = false
let postDeathWrites = 0

export function childArmsLifetimeWatch() {
	if (child !== "spawning") return
	// Re-check ppid immediately after arming PR_SET_PDEATHSIG / lifetime pipe:
	// if parent already died, terminate immediately without entering armed/writing.
	if (parent === "sigkilled" || parent === "exitedCatchable") {
		child = "exited"
		return
	}
	child = "armed"
}

export function childWrites() {
	if (child !== "armed") return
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
	if (parent !== "joiningChild" || child === "exited") return
	child = "exited"
}

export function parentExitsAfterJoin() {
	if (parent !== "joiningChild" || child !== "exited") return
	parent = "exitedCatchable"
}

export function parentSigkilled() {
	if (parent !== "running" && parent !== "joiningChild") return
	// Kernel closes lifetime pipe and delivers PR_SET_PDEATHSIG(SIGKILL) to armed child.
	parent = "sigkilled"
	pipeClosed = true
	if (child === "armed" || child === "writing") {
		child = "exited"
	}
}

export function invariant_catchableExitReapsChildFirst() {
	return parent !== "exitedCatchable" || child === "exited"
}

export function invariant_noPostDeathWrites() {
	return postDeathWrites === 0
}
