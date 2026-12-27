import { type EventLoopSlicer, runSync } from "./event-loop-slicer.ts";
import type { LoadFolds } from "./session-history-reduce.ts";
import { isLifecycleBookkeeping } from "./lifecycle-bookkeeping.ts";
import type { CompactionEntry, FileEntry, SessionEntry } from "./session-manager.ts";

/**
 * The part of a loaded session file the resident mirror keeps (senpi#3519).
 *
 * A reopened session needs only what its context is built from: the latest compaction on the
 * leaf's branch and everything from that compaction's first kept entry on. The entries before it
 * stay in the session file, where full-history readers (`getEntries`, `getTree`, `getEntry`,
 * branching to an old entry) already reload them, exactly as they do after a live compaction.
 */
export interface LoadedTail {
	/** The header, what a branch reader needs of the leaf's path before the kept window, and the window itself. */
	readonly retained: FileEntry[];
	/** Ids of the entries the mirror leaves out; a new entry must never reuse one. */
	readonly trimmedIds: readonly string[];
	/** How many entries at the end of `retained` are the file's own tail, in order (senpi#2537). */
	readonly windowLength: number;
}

/**
 * Returns the retained tail of `entries` as loaded from a session file, or undefined when the whole
 * file has to stay resident: no compaction on the leaf's branch, duplicated ids, a first kept entry
 * that is not on the leaf's branch, or an entry from the kept window on that branch whose parent is
 * outside it (a branch forked from before the window), which a trimmed mirror could not link.
 *
 * Retained entries are shallow copies: the prefix is relinked into one chain and the window's root
 * entries hang off its end, as `_trimMirrorAfterCompaction` links them after a live compaction.
 */
export function* planLoadedTail(
	entries: readonly FileEntry[],
	folds?: LoadFolds,
	slicer?: EventLoopSlicer,
): Generator<void, LoadedTail | undefined> {
	// One file-order index serves the ancestor walk and the window's parent checks, even for forward references.
	const order = new Map<string, number>();
	let header: FileEntry | undefined;
	let leaf: SessionEntry | undefined;
	for (let i = 0; i < entries.length; i++) {
		if (slicer?.indexDue) yield;
		const entry = entries[i];
		if (entry.type === "session") {
			header ??= entry;
			continue;
		}
		if (order.has(entry.id)) return undefined;
		order.set(entry.id, i);
		leaf = entry;
	}

	const path: SessionEntry[] = [];
	const pathIds = new Set<string>();
	let compaction: CompactionEntry | undefined;
	while (leaf && !pathIds.has(leaf.id)) {
		if (slicer?.indexDue) yield;
		pathIds.add(leaf.id);
		path.push(leaf);
		if (leaf.type === "compaction") compaction ??= leaf;
		const parent = leaf.parentId === null ? undefined : order.get(leaf.parentId);
		if (parent === undefined) break;
		const entry = entries[parent];
		if (entry.type === "session") break;
		leaf = entry;
	}
	if (folds) yield* folds.selectBranch(path, slicer);
	if (!compaction || !pathIds.has(compaction.firstKeptEntryId)) return undefined;
	const start = order.get(compaction.firstKeptEntryId);
	if (start === undefined) return undefined;
	const firstKept = entries[start];
	if (firstKept.type === "session") return undefined;
	const boundaryParent = firstKept.parentId;
	// If a fork requires the full mirror, no prefix state needs interpreting or relinking.
	for (let i = start; i < entries.length; i++) {
		if (slicer?.indexDue) yield;
		const entry = entries[i];
		if (entry.type === "session") continue;
		if (entry.parentId !== null && entry.parentId !== boundaryParent && (order.get(entry.parentId) ?? -1) < start)
			return undefined;
	}

	const trimmedIds: string[] = [];
	const prefix = yield* selectPrefix(entries, start, pathIds, slicer, trimmedIds);
	if (trimmedIds.length === 0) return undefined;
	const retained: FileEntry[] = header === undefined ? [] : [header];
	let parentId: string | null = null;
	for (const entry of prefix) {
		if (slicer?.indexDue) yield;
		retained.push({ ...entry, parentId });
		parentId = entry.id;
	}
	const beforeWindow = retained.length;
	for (let i = start; i < entries.length; i++) {
		if (slicer?.indexDue) yield;
		const entry = entries[i];
		if (entry.type === "session") continue;
		retained.push(entry.parentId === boundaryParent ? { ...entry, parentId } : entry);
	}
	return { retained, trimmedIds, windowLength: retained.length - beforeWindow };
}

/**
 * What the resident mirror keeps from before a compaction's kept window, after a live compaction and on reopen
 * alike, in file order: every label and session name, which describe the whole session rather than one branch, and
 * of the leaf path's other entries the newest of each kind (each `customType` for a custom entry) - the model and
 * thinking level the window starts from, the latest compaction, an extension's latest state marker, which is what a
 * branch reader walking back for the newest one finds. Conversation (`message`, `custom_message`) is what the
 * compaction summarized, and lifecycle bookkeeping is folded from the whole history (senpi#7596); both, and every
 * older marker of a kind, stay in the file, where full-history reads and `reduceHistory` folds get them. Without the
 * newest-per-kind bound the mirror grew with the session's age: a 32-compaction orchestrator kept 11,486 pre-window
 * entries, 54.6 MB of live heap against 9.4 MB (senpi#8168).
 */
export function retainedBeforeWindow(prefix: readonly FileEntry[], pathIds: ReadonlySet<string>): SessionEntry[] {
	return runSync(selectPrefix(prefix, prefix.length, pathIds));
}

function* selectPrefix(
	entries: readonly FileEntry[],
	end: number,
	pathIds: ReadonlySet<string>,
	slicer?: EventLoopSlicer,
	trimmedIds?: string[],
): Generator<void, SessionEntry[]> {
	const newestOfKind = new Map<string, string>();
	for (let i = 0; i < end; i++) {
		if (slicer?.indexDue) yield;
		const entry = entries[i];
		if (entry.type === "session" || !pathIds.has(entry.id) || !isStateBeforeWindow(entry)) continue;
		newestOfKind.set(entry.type === "custom" ? `custom:${entry.customType}` : entry.type, entry.id);
	}
	const kept = new Set<string>();
	for (const id of newestOfKind.values()) {
		if (slicer?.indexDue) yield;
		kept.add(id);
	}
	const prefix: SessionEntry[] = [];
	for (let i = 0; i < end; i++) {
		if (slicer?.indexDue) yield;
		const entry = entries[i];
		if (entry.type === "session") continue;
		if (entry.type === "label" || entry.type === "session_info" || kept.has(entry.id)) prefix.push(entry);
		else trimmedIds?.push(entry.id);
	}
	return prefix;
}

function isStateBeforeWindow(entry: SessionEntry): boolean {
	return entry.type !== "message" && entry.type !== "custom_message" && !isLifecycleBookkeeping(entry);
}
