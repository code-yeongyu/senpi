import { POLICY_REFUSAL_ENTRY } from "../policy-refusal-entry.ts";
import type { SessionEntry } from "../session-manager.ts";

export interface WarmAnchorSnapshot {
	firstKeptEntryId: string;
	prefixEntryIds: readonly string[];
	readonly prefixEditIds?: readonly string[];
	latestCompactionEntryId: string | null;
}

function latestCompactionEntryId(entries: readonly SessionEntry[]): string | null {
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index];
		if (entry.type === "compaction") return entry.id;
	}
	return null;
}

/** Edits live after their targets, sometimes even after the retained cut. */
function prefixEdits(entries: readonly SessionEntry[], prefix: readonly string[]): string[] {
	let ids: Set<string> | undefined;
	const edits: string[] = [];
	for (let i = prefix.length; i < entries.length; i++) {
		const entry = entries[i];
		// Even a receipt in the retained tail can put an earlier tool step
		// outside the summary while the refusal is unresolved.
		if (entry.type === "custom" && entry.customType === POLICY_REFUSAL_ENTRY) edits.push(entry.id);
		if (entry.type !== "context_edit") continue;
		ids ??= new Set(prefix);
		if (ids.has(entry.targetId)) edits.push(entry.id);
	}
	return edits;
}

export function createWarmAnchorSnapshot(
	firstKeptEntryId: string,
	branchEntries: readonly SessionEntry[],
): WarmAnchorSnapshot | undefined {
	const anchorIndex = branchEntries.findIndex((entry) => entry.id === firstKeptEntryId);
	if (anchorIndex === -1) return undefined;
	const prefixEntryIds = branchEntries.slice(0, anchorIndex).map((entry) => entry.id);
	const edits = prefixEdits(branchEntries, prefixEntryIds);
	return {
		firstKeptEntryId,
		prefixEntryIds,
		...(edits.length ? { prefixEditIds: edits } : {}),
		latestCompactionEntryId: latestCompactionEntryId(branchEntries),
	};
}

/**
 * A warm summary describes the entries before its cut point, so growth after that
 * cut - idle wait notices, monitor state, and the user's next prompt - leaves it
 * accurate. Validity is therefore a property of the summarized prefix, not of a
 * monotonic message revision, which counts appends the summary never covered.
 *
 * The compaction boundary is compared by IDENTITY rather than array position:
 * compaction records are appended after the entries they summarize, so a valid
 * next-generation anchor routinely precedes the boundary it updates, and two
 * sibling branches can carry different boundaries at the same index.
 */
export function isWarmSummaryAnchorValid(
	snapshot: WarmAnchorSnapshot,
	currentBranchEntries: readonly SessionEntry[],
): boolean {
	const anchorIndex = currentBranchEntries.findIndex((entry) => entry.id === snapshot.firstKeptEntryId);
	if (anchorIndex === -1) return false;
	if (latestCompactionEntryId(currentBranchEntries) !== snapshot.latestCompactionEntryId) return false;
	if (anchorIndex !== snapshot.prefixEntryIds.length) return false;
	for (let index = 0; index < anchorIndex; index++) {
		if (currentBranchEntries[index]?.id !== snapshot.prefixEntryIds[index]) return false;
	}
	const expected = snapshot.prefixEditIds ?? [];
	const current = prefixEdits(currentBranchEntries, snapshot.prefixEntryIds);
	return current.length === expected.length && current.every((id, i) => id === expected[i]);
}
