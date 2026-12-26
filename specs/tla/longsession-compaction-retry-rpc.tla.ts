// Long-session compaction + 503 retry/fallback + RPC liveness + memory release + hot-check self-healing (senpi#9308).
// Bounded model: 1 primary (failing 503) + 1 fallback, up to 2 incoming deliveries,
// 1 RPC set_model, read-only get_state probes, and 1 memory-pressure episode.
type Phase = "idle" | "compacting" | "running"
type Model = "primary" | "fallback"
type SetModelState = "none" | "deferred" | "applied" | "refused_busy"

let phase: Phase = "idle"
let model: Model = "primary"
let primary503 = true
let needsCompaction = true
let compactionFailed = false
let fallbackTried = false
let admitted = 0
let queued = 0
let settled = 0
let readProbes = 0
let rpcSetModel: SetModelState = "none"
let blobsSpilled = true
let rehydrated = false
let rehydratedByRead = false
let pinnedAfterFailure = false
let memPressure = false
let gcReleased = false
let cooldownStuck = false

export function admitDelivery() {
	if (admitted >= 2) return
	admitted++
	queued++
}

export function startPrePromptCompaction() {
	if (phase !== "idle" || queued === 0 || !needsCompaction) return
	phase = "compacting"
	compactionFailed = false
	rehydrated = true
	blobsSpilled = false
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
	rehydrated = false
	blobsSpilled = true
	pinnedAfterFailure = false
	phase = "idle"
	if (rpcSetModel === "deferred") {
		rpcSetModel = "applied"
		model = "fallback"
	}
}

export function compactionFailTerminal() {
	if (phase !== "compacting") return
	if (model === "primary" && primary503 && !fallbackTried) return
	compactionFailed = true
	rehydrated = false
	blobsSpilled = true
	pinnedAfterFailure = false
	phase = "idle"
	if (rpcSetModel === "deferred") {
		rpcSetModel = "applied"
		model = "fallback"
	}
}

export function startTurn() {
	if (phase !== "idle" || queued === 0 || needsCompaction) return
	phase = "running"
	rehydrated = true
	blobsSpilled = false
}

export function finishTurn() {
	if (phase !== "running") return
	queued--
	settled++
	rehydrated = false
	blobsSpilled = true
	phase = "idle"
	if (rpcSetModel === "deferred") {
		rpcSetModel = "applied"
		model = "fallback"
	}
}

export function rpcGetStateProbe() {
	if (readProbes >= 1 || !blobsSpilled || rehydrated) return
	readProbes++
	rehydratedByRead = false
}

export function rpcSetModelRequest() {
	if (rpcSetModel !== "none") return
	if (phase === "running" || phase === "compacting") {
		rpcSetModel = "deferred"
		return
	}
	rpcSetModel = "applied"
	model = "fallback"
}

export function triggerMemoryPressure() {
	if (memPressure || gcReleased) return
	memPressure = true
}

export function hotCheckReleaseAndTrim() {
	if (!memPressure || gcReleased) return
	if (phase === "idle") {
		rehydrated = false
		blobsSpilled = true
		pinnedAfterFailure = false
	}
	gcReleased = true
	cooldownStuck = false
	memPressure = false
}

export const noCompaction503Wedge = () => !compactionFailed || model === "fallback" || !primary503
export const setModelNeverRefusedBusyDuringCompaction = () => rpcSetModel !== "refused_busy"
export const deferredSetModelAppliesWhenIdle = () => phase !== "idle" || rpcSetModel !== "deferred"
export const readOnlyProbeNeverRehydrates = () => !rehydratedByRead
export const idleHasNoPinnedBlobs = () => phase !== "idle" || !pinnedAfterFailure
export const pressureNeverStucksCooldown = () => !cooldownStuck
export const noBacklogLoss = () => queued + settled === admitted
