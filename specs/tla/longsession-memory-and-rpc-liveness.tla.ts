// Long-session host reliability (senpi#4999, #7966, #8168): two-session open/close with post-close
// registry eviction, MCP per-call AbortSignal isolation, idle and aggressive resident spill through
// releaseSettledSessionMemory, concurrent get_state without disk rehydration, and compaction 503
// fallback with set_model deferral across the isCompacting edge.
// Bounded model: two live session slots across open/close waves, two MCP calls on one long-lived
// caller signal, two concurrent get_state probes, and one primary/fallback compaction lifecycle.
type CompactionPhase = "idle" | "compacting"
type Model = "primary" | "fallback"
type SetModelState = "none" | "deferred" | "applied" | "refused_busy"
type ReleaseMode = "none" | "idle" | "aggressive"

let openSessions = 0
let closingSessions = 0
let registrySize = 0

let phase: CompactionPhase = "idle"
let model: Model = "primary"
let primary503 = true
let needsCompaction = true
let compactionFailed = false
let fallbackTried = false
let isCompacting = false
let setModel: SetModelState = "none"

let residentBlobs = 2
let runtimeTokenized = false
let lastRelease: ReleaseMode = "none"
let materializedAfterRelease = false

let mcpInFlight = 0
let mcpStarted = 0
let callerListeners = 0
let callerAborted = false
let mcpCancelled = false

let getStateStarted = 0
let getStateInFlight = 0
let rehydratedByRead = false

function hasOpenSession(): boolean {
	return openSessions > 0
}

export function openSession() {
	if (registrySize >= 2) return
	openSessions++
	registrySize++
}

export function beginCloseSession() {
	if (openSessions === 0) return
	openSessions--
	closingSessions++
}

export function finishCloseSession() {
	if (closingSessions === 0) return
	closingSessions--
	registrySize--
}

function releaseSettledSessionMemory(aggressive: boolean) {
	if (aggressive) residentBlobs = 0
	else if (residentBlobs > 1) residentBlobs = 1
	runtimeTokenized = true
	lastRelease = aggressive ? "aggressive" : "idle"
	materializedAfterRelease = false
}

export function idleSettleRelease() {
	if (phase !== "idle" || !hasOpenSession()) return
	releaseSettledSessionMemory(false)
}

export function hostMemoryPressure() {
	if (phase !== "idle" || !hasOpenSession()) return
	releaseSettledSessionMemory(true)
}

export function startCompaction() {
	if (phase !== "idle" || !needsCompaction || !hasOpenSession()) return
	phase = "compacting"
	isCompacting = true
	compactionFailed = false
	residentBlobs = 2
	runtimeTokenized = false
	materializedAfterRelease = true
}

export function compactionHit503AndFallback() {
	if (phase !== "compacting" || model !== "primary" || !primary503 || fallbackTried) return
	fallbackTried = true
	model = "fallback"
}

export function compactionSucceed() {
	if (phase !== "compacting") return
	if (model === "primary" && primary503) return
	needsCompaction = false
	compactionFailed = false
	phase = "idle"
	isCompacting = false
	applyDeferredSetModel()
	releaseSettledSessionMemory(false)
}

export function compactionFailTerminal() {
	if (phase !== "compacting") return
	if (model === "primary" && primary503 && !fallbackTried) return
	compactionFailed = true
	phase = "idle"
	isCompacting = false
	applyDeferredSetModel()
	releaseSettledSessionMemory(false)
}

export function rpcSetModelRequest() {
	if (setModel !== "none") return
	if (isCompacting) {
		setModel = "deferred"
		return
	}
	setModel = "applied"
	model = "fallback"
}

function applyDeferredSetModel() {
	if (setModel !== "deferred") return
	if (isCompacting) return
	setModel = "applied"
	model = "fallback"
}

export function startMcpCall() {
	if (!hasOpenSession() || mcpStarted >= 2) return
	mcpStarted++
	mcpInFlight++
	callerListeners++
	if (callerAborted) mcpCancelled = true
}

export function finishMcpCall() {
	if (mcpInFlight === 0) return
	mcpInFlight--
	callerListeners--
}

export function abortCallerSignal() {
	if (callerAborted) return
	callerAborted = true
	if (mcpInFlight > 0) mcpCancelled = true
}

export function startGetState() {
	if (!hasOpenSession() || getStateStarted >= 2) return
	getStateStarted++
	getStateInFlight++
}

export function finishGetState() {
	if (getStateInFlight === 0) return
	getStateInFlight--
}

export const noClosedSessionRetained = () =>
	registrySize === openSessions + closingSessions

export const mcpListenersMatchInFlight = () => callerListeners === mcpInFlight

export const callerAbortForwardsToInFlightCall = () =>
	!callerAborted || mcpInFlight === 0 || mcpCancelled

export const readOnlyProbeNeverRehydrates = () => !rehydratedByRead

export const idleReleaseCapsResident = () =>
	lastRelease !== "idle" || materializedAfterRelease || residentBlobs <= 1

export const aggressivePressureSpillsToZero = () =>
	lastRelease !== "aggressive" || materializedAfterRelease || residentBlobs === 0

export const runtimeMessagesTokenizedAfterRelease = () =>
	lastRelease === "none" || materializedAfterRelease || runtimeTokenized

export const failedCompactionReleasesMemory = () =>
	!compactionFailed || phase !== "idle" || residentBlobs <= 1

export const noCompaction503Wedge = () =>
	!compactionFailed || model === "fallback" || !primary503

export const deferredSetModelAppliesWhenIdle = () =>
	phase !== "idle" || setModel !== "deferred"

export const setModelNeverRefusedBusyDuringCompaction = () =>
	setModel !== "refused_busy"
