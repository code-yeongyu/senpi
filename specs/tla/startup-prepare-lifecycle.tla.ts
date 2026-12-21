// Startup runtime-snapshot child-prepare, compile-cache flush, and extension source-identity lifecycle (#9215, #9252).
// Models the boundary across cli.ts, runtime-snapshot/prepare-child.ts, compile-cache.ts, main.ts,
// cli/print-then-exit.ts, cli/host-emit.ts, modes/rpc/host-ensure-start.ts, and
// core/extensions/extension-source-identity.ts:
// - Node warms cold compile caches in a prepare child; Bun skips serialized child preparation, loads in-process,
//   and flushes any programmatic OR inherited cold compile cache before starting a mode OR emitting one-shot
//   stdout (dispatchHostCommand / exitAfterOutput), so no compile-cache flush shifts past output into exit.
// - Freshly materialized files inside a finalized runtime snapshot settle immediately for stat-identity caching,
//   while fresh user-edited and .tmp-* staging files stay unstable during RACY_TIMESTAMP_MS.
type Runtime = "node" | "bun";
type SnapshotState = "cold" | "warm";
type EntryKind = "mode" | "oneShotOutput";
type ExtSourceKind = "user" | "staging" | "finalized-snapshot";
type Phase = "config" | "snapshot" | "prepared" | "running" | "exited";

let phase: Phase = "config";
let runtime: Runtime = "node";
let snapshotState: SnapshotState = "cold";
let entryKind: EntryKind = "mode";
let cacheEnabled = false;
let cacheInherited = false;
let alreadyPrepareChild = false;
let hasDescriptorOrInspector = false;
let extSourceKind: ExtSourceKind = "user";
let extFresh = true;

let spawnedPrepareChild = false;
let coldCacheDirty = false;
let flushedBeforeBoundary = false;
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

export function chooseEntryKind(next: EntryKind) {
	if (phase !== "config") return;
	entryKind = next;
}

export function chooseCacheEnabled(next: boolean) {
	if (phase !== "config") return;
	cacheEnabled = next;
}

export function chooseCacheInherited(next: boolean) {
	if (phase !== "config") return;
	cacheInherited = next;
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
	const bunCacheActive = runtime === "bun" && !alreadyPrepareChild && (cacheEnabled || cacheInherited);
	if (snapshotState === "cold" && bunCacheActive) {
		coldCacheDirty = true;
	}
	phase = "prepared";
}

export function startMode() {
	if (phase !== "prepared") return;
	extIdentityStable = !extFresh || extSourceKind === "finalized-snapshot";
	if (runtime === "bun" && coldCacheDirty) {
		flushedBeforeBoundary = true;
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
	entryKind !== "mode" ||
	snapshotState !== "cold" ||
	(!cacheEnabled && !cacheInherited) ||
	alreadyPrepareChild ||
	(flushedBeforeBoundary && !flushedAtExit);

export const bunNeverFlushesAfterOutput = () =>
	(phase !== "running" && phase !== "exited") ||
	runtime !== "bun" ||
	entryKind !== "oneShotOutput" ||
	snapshotState !== "cold" ||
	(!cacheEnabled && !cacheInherited) ||
	alreadyPrepareChild ||
	(flushedBeforeBoundary && !flushedAtExit);

export const userAndStagingFreshNeverStable = () =>
	(phase !== "running" && phase !== "exited") ||
	!extFresh ||
	extSourceKind === "finalized-snapshot" ||
	!extIdentityStable;

export const finalizedSnapshotAlwaysStable = () =>
	(phase !== "running" && phase !== "exited") ||
	extSourceKind !== "finalized-snapshot" ||
	extIdentityStable;
