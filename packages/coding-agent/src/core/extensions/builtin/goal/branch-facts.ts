import type { ReadonlySessionManager, SessionEntry } from "../../../session-manager.ts";
import { type DeadlineStopData, deadlineStopPendingSinceLastTurn } from "../../../turn-deadline.ts";
import { ANTHROPIC_SUBSCRIPTION_COMPACT_ENTRY_TYPE } from "../compaction/lane-policy.ts";
import { getLatestTodoStateFromBranchEntries, type TodoState } from "../todotools/state.ts";

/** What the goal builtin asks of the branch at every turn end; small, so remembering it holds no message body. */
export interface GoalBranchFacts {
	readonly todo: TodoState;
	readonly deadlineStop: DeadlineStopData | undefined;
	/** The entry of the last compaction Claude Code made of its own transcript, which no longer holds what came before. */
	readonly claudeCompactionId: string | undefined;
}

interface Position {
	readonly sessionId: string;
	readonly leafId: string | null;
	readonly entryCount: number;
}

interface Memory {
	/** Rises each time the facts are forgotten, so a read that was under way then can tell. */
	readonly generation: number;
	readonly known?: Position & { readonly facts: GoalBranchFacts };
}

const remembered = new WeakMap<ReadonlySessionManager, Memory>();

function factsOf(entries: SessionEntry[], before?: GoalBranchFacts): GoalBranchFacts {
	const userSpoke = entries.some((entry) => entry.type === "message" && entry.message.role === "user");
	return {
		todo: getLatestTodoStateFromBranchEntries(entries, before?.todo),
		deadlineStop: deadlineStopPendingSinceLastTurn(entries) ?? (userSpoke ? undefined : before?.deadlineStop),
		claudeCompactionId:
			entries.findLast(
				(entry) => entry.type === "custom" && entry.customType === ANTHROPIC_SUBSCRIPTION_COMPACT_ENTRY_TYPE,
			)?.id ?? before?.claudeCompactionId,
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
	remembered.set(session, { generation: generationOf(session) + 1 });
}

function generationOf(session: ReadonlySessionManager): number {
	return remembered.get(session)?.generation ?? 0;
}

function positionOf(session: ReadonlySessionManager): Position {
	return { sessionId: session.getSessionId(), leafId: session.getLeafId(), entryCount: session.getEntryCount() };
}

function isAt(session: ReadonlySessionManager, position: Position): boolean {
	const now = positionOf(session);
	return (
		now.sessionId === position.sessionId && now.leafId === position.leafId && now.entryCount === position.entryCount
	);
}

/**
 * The facts of the current branch as `getBranch()` shows it. That read parses every paged-out body from the session
 * file, so it runs once; later calls read only the entries appended since.
 *
 * The caller decides on the answer right away (continue a goal, complete it, nudge about todos), so a read the session
 * overtook goes on until its answer is the present one. Only that answer is remembered.
 */
export async function readGoalBranchFacts(session: ReadonlySessionManager): Promise<GoalBranchFacts> {
	// A minimal session manager (test fakes, older hosts) offers only getBranch().
	if (typeof session.getLeafId !== "function") return factsOf(await session.getBranch());
	let before = remembered.get(session)?.known;
	for (;;) {
		const generation = generationOf(session);
		let position = positionOf(session);
		const appended = before && (await appendedSince(session, before, position));
		let facts: GoalBranchFacts;
		if (before && appended) {
			facts = factsOf(appended, before.facts);
		} else {
			position = positionOf(session);
			facts = factsOf(await session.getBranch());
		}
		if (generationOf(session) !== generation) {
			before = remembered.get(session)?.known;
			continue;
		}
		before = { ...position, facts };
		if (isAt(session, position)) {
			remembered.set(session, { generation, known: before });
			return facts;
		}
	}
}
