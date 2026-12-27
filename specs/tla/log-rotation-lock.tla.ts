type Guard = "none" | "a" | "b" | "c";
type Lock = "none" | "stale-a" | "b" | "c";

let guard: Guard = "none";
let lock: Lock = "stale-a";
let tombstone: Lock = "none";
let inspected = false;
let owners = new Set<string>();
let rotated = new Set<string>();

export function procAInspectsStale() {
	if (guard !== "none" || lock !== "stale-a" || inspected) return;
	guard = "a";
	inspected = true;
}

export function procAMovesStaleLockToTombstone() {
	if (guard !== "a" || !inspected || lock !== "stale-a") return;
	lock = "none";
	tombstone = "stale-a";
}

// B is the fresh lock published while A's tombstone window is open. The guard
// is the protocol boundary: without it, B can publish before A removes the
// tombstone and A's stale cleanup can erase B's lock path.
export function procBPublishesFreshLock() {
	if (guard !== "none") return;
	if (lock !== "none" || tombstone !== "stale-a") return;
	lock = "b";
	owners.add("b");
}

export function procAUnlinksQuarantinedLock() {
	if (guard !== "a" || tombstone !== "stale-a") return;
	tombstone = "none";
	lock = "none";
	guard = "none";
	inspected = false;
}

export function procCAcquiresAfterCleanup() {
	if (guard !== "none" || lock !== "none") return;
	lock = "c";
	owners.add("c");
}

export function procCRotatesArchive() {
	if (lock !== "c" || rotated.has("c")) return;
	rotated.add("c");
}

export const atMostOneRotator = () => owners.size <= 1;
export const archiveRotationHasLock = () => rotated.size === 0 || lock === "c";
