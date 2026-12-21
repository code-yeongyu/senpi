// Startup runtime-snapshot child-prepare, compile-cache flush, and extension source-identity lifecycle (#9215).
// Models the boundary across cli.ts, runtime-snapshot/prepare-child.ts, compile-cache.ts, main.ts, and
// core/extensions/extension-source-identity.ts:
// - Node warms cold compile caches in a prepare child; Bun skips serialized child preparation, loads in-process,
//   and flushes the cold compile cache before starting the mode so no flush shifts to exit.
// - Freshly materialized files inside a finalized runtime snapshot settle immediately for stat-identity caching,
//   while fresh user-edited and .tmp-* staging files stay unstable during RACY_TIMESTAMP_MS.
type Runtime = "node" | "bun";
type SnapshotState = "cold" | "warm";
type ExtSourceKind = "user" | "staging" | "finalized-snapshot";
type Phase = "config" | "snapshot" | "prepared" | "running" | "exited";

let phase: Phase = "config";
let runtime: Runtime = "node";
let snapshotState: SnapshotState = "cold";
let cacheEnabled = false;
let alreadyPrepareChild = false;
let hasDescriptorOrInspector = false;
let extSourceKind: ExtSourceKind = "user";
let extFresh = true;

let spawnedPrepareChild = false;
let coldCacheDirty = false;
let flushedBeforeMode = false;
let flushedAtExit = false;
let extIdentityStable = false;

export function chooseRuntime(next: Runtime) {
	if (phase !== "config") return;
	runtime = next;
}

export function chooseSnapshot(next: SnapshotState) {
	if (phase !== "config") return;
	snapshotState = next;
}

export function chooseCacheEnabled(next: boolean) {
	if (phase !== "config") return;
	cacheEnabled = next;
}

export function chooseAlreadyPrepareChild(next: boolean) {
	if (phase !== "config") return;
	alreadyPrepareChild = next;
}

export function chooseDescriptorOrInspector(next: boolean) {
	if (phase !== "config") return;
	hasDescriptorOrInspector = next;
}

export function chooseExtSource(next: ExtSourceKind) {
	if (phase !== "config") return;
	extSourceKind = next;
}

export function chooseExtFresh(next: boolean) {
	if (phase !== "config") return;
	extFresh = next;
}

export function enterSnapshot() {
	if (phase !== "config") return;
	phase = "snapshot";
}

export function runPrepareStep() {
	if (phase !== "snapshot") return;
	const mayPrepareInChild =
		cacheEnabled && !hasDescriptorOrInspector && !alreadyPrepareChild && runtime !== "bun";
	if (snapshotState === "cold" && mayPrepareInChild) {
		spawnedPrepareChild = true;
	}
	if (snapshotState === "cold" && cacheEnabled && runtime === "bun" && !alreadyPrepareChild) {
		coldCacheDirty = true;
	}
	phase = "prepared";
}

export function startMode() {
	if (phase !== "prepared") return;
	extIdentityStable = !extFresh || extSourceKind === "finalized-snapshot";
	if (runtime === "bun" && cacheEnabled && coldCacheDirty) {
		flushedBeforeMode = true;
		coldCacheDirty = false;
	}
	phase = "running";
}

export function exitSession() {
	if (phase !== "running") return;
	if (coldCacheDirty) {
		flushedAtExit = true;
		coldCacheDirty = false;
	}
	phase = "exited";
}

export const bunSkipsSerializedPrepare = () => runtime !== "bun" || !spawnedPrepareChild;

export const nodeColdEligiblePreparesInChild = () =>
	phase === "config" ||
	phase === "snapshot" ||
	runtime !== "node" ||
	snapshotState !== "cold" ||
	!cacheEnabled ||
	alreadyPrepareChild ||
	hasDescriptorOrInspector ||
	spawnedPrepareChild;

export const prepareChildNeverRecurses = () => !alreadyPrepareChild || !spawnedPrepareChild;

export const warmSnapshotNeverPreparesInChild = () => snapshotState !== "warm" || !spawnedPrepareChild;

export const bunColdFlushesBeforeMode = () =>
	(phase !== "running" && phase !== "exited") ||
	runtime !== "bun" ||
	snapshotState !== "cold" ||
	!cacheEnabled ||
	alreadyPrepareChild ||
	flushedBeforeMode;

export const noFlushShiftedToExit = () => !flushedAtExit;

export const nodeNeverFlushesInMain = () => runtime !== "node" || !flushedBeforeMode;

export const userAndStagingFreshNeverStable = () =>
	(phase !== "running" && phase !== "exited") ||
	!extFresh ||
	extSourceKind === "finalized-snapshot" ||
	!extIdentityStable;

export const finalizedSnapshotAlwaysStable = () =>
	(phase !== "running" && phase !== "exited") ||
	extSourceKind !== "finalized-snapshot" ||
	extIdentityStable;
