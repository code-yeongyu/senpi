import type { ReadonlySessionManager, SessionEntry } from "../../../session-manager.ts";
import { type DeadlineStopData, deadlineStopPendingSinceLastTurn } from "../../../turn-deadline.ts";
import { getLatestTodoStateFromBranchEntries, type TodoState } from "../todotools/state.ts";

/** What the goal builtin asks of the branch at every turn end; small, so remembering it holds no message body. */
export interface GoalBranchFacts {
	readonly todo: TodoState;
	readonly deadlineStop: DeadlineStopData | undefined;
}

interface Position {
	readonly sessionId: string;
	readonly leafId: string | null;
	readonly entryCount: number;
}

const remembered = new WeakMap<ReadonlySessionManager, Position & { readonly facts: GoalBranchFacts }>();

function factsOf(entries: SessionEntry[], before?: GoalBranchFacts): GoalBranchFacts {
	const userSpoke = entries.some((entry) => entry.type === "message" && entry.message.role === "user");
	return {
		todo: getLatestTodoStateFromBranchEntries(entries, before?.todo),
		deadlineStop: deadlineStopPendingSinceLastTurn(entries) ?? (userSpoke ? undefined : before?.deadlineStop),
	};
}

/**
 * The entries between a remembered leaf and `now`, or undefined when the branch is not that one plus every entry the
 * session gained since. A compaction changes what `getBranch()` shows of the entries before it, so it always asks for a
 * new read, also when the session moved off it again.
 */
async function appendedSince(
	session: ReadonlySessionManager,
	before: Position,
	now: Position,
): Promise<SessionEntry[] | undefined> {
	const added = now.entryCount - before.entryCount;
	if (before.sessionId !== now.sessionId || added < 0) return undefined;
	const appended: SessionEntry[] = [];
	for (let id = now.leafId; id !== before.leafId;) {
		if (id === null || appended.length === added) return undefined;
		const entry = await session.getEntry(id);
		if (entry === undefined || entry.type === "compaction") return undefined;
		appended.push(entry);
		id = entry.parentId;
	}
	return appended.length === added ? appended.reverse() : undefined;
}

/**
 * Moving through the session tree can bring compacted entries back into the branch without moving its leaf, and a
 * reload keeps the session manager, so neither may trust what was remembered before it.
 */
export function forgetGoalBranchFacts(session: ReadonlySessionManager): void {
	remembered.delete(session);
}

function positionOf(session: ReadonlySessionManager): Position {
	return { sessionId: session.getSessionId(), leafId: session.getLeafId(), entryCount: session.getEntryCount() };
}

/**
 * The facts of the current branch as `getBranch()` shows it. That read parses every paged-out body from the session
 * file, so it runs once; later calls read only the entries appended since.
 */
export async function readGoalBranchFacts(session: ReadonlySessionManager): Promise<GoalBranchFacts> {
	// A minimal session manager (test fakes, older hosts) offers only getBranch().
	if (typeof session.getLeafId !== "function") return factsOf(await session.getBranch());
	const before = remembered.get(session);
	let position = positionOf(session);
	const appended = before && (await appendedSince(session, before, position));
	let facts: GoalBranchFacts;
	if (before && appended) {
		facts = factsOf(appended, before.facts);
	} else {
		position = positionOf(session);
		facts = factsOf(await session.getBranch());
	}
	remembered.set(session, { ...position, facts });
	return facts;
}
