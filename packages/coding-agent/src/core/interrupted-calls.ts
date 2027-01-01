import { type SavedQuestion, savedQuestionOf } from "./extensions/builtin/ask-user/saved-question.ts";
import type { SessionEntry, SessionManager } from "./session-manager.ts";

export interface OpenCall {
	readonly id: string;
	readonly name: string;
}

export interface OpenCalls {
	/** The calls without a result from the entry `cut` on, oldest first; none for an entry the history does not hold. */
	from(cut: string): readonly OpenCall[];
	readonly questions: ReadonlyMap<string, SavedQuestion | "unreadable">;
}

/** What one entry says about calls; a history that can only be read from its start keeps these, not the entries. */
interface CallFacts {
	readonly entryId: string;
	readonly calls: readonly OpenCall[];
	readonly answered: string | undefined;
	readonly question: ReturnType<typeof savedQuestionOf>;
}

function callFacts(entry: SessionEntry): CallFacts {
	const message = entry.type === "message" ? entry.message : undefined;
	return {
		entryId: entry.id,
		calls:
			message?.role === "assistant"
				? message.content.flatMap((part) => (part.type === "toolCall" ? [{ id: part.id, name: part.name }] : []))
				: [],
		answered: message?.role === "toolResult" ? message.toolCallId : undefined,
		question: savedQuestionOf(entry),
	};
}

/**
 * The tool calls that have no result after any of `cuts` (entry ids). One walk from the end back to the earliest cut
 * answers for all of them: a session can hold hundreds, and what lies before the earliest one is not read.
 */
export async function openCallsAfter(history: SessionManager, cuts: ReadonlySet<string>): Promise<OpenCalls> {
	let newestFirst: OpenCall[] = [];
	let answered = new Set<string>();
	let questions = new Map<string, SavedQuestion | "unreadable">();
	let opened = new Map<string, number>();
	const back = ({ entryId, calls, answered: result, question }: CallFacts): void => {
		if (question !== undefined && !questions.has(question[0])) questions.set(...question);
		if (result !== undefined) answered.add(result);
		for (const call of calls.toReversed()) {
			if (answered.has(call.id)) continue;
			answered.add(call.id);
			newestFirst.push(call);
		}
		if (cuts.has(entryId)) opened.set(entryId, newestFirst.length);
	};
	const takeBack = (entry: SessionEntry): boolean => {
		back(callFacts(entry));
		return opened.size < cuts.size;
	};
	// Of an id that stands twice the walk back meets the last entry, but the first one is meant.
	const walked =
		!history.repeatsEntryIds() && (await history.walkHistory({ from: "newest" }, takeBack)).kind === "walked";
	if (!walked) {
		newestFirst = [];
		answered = new Set();
		questions = new Map();
		opened = new Map();
		const facts: CallFacts[] = [];
		for await (const entry of history.entries()) {
			const fact = callFacts(entry);
			if (
				cuts.has(fact.entryId) ||
				fact.calls.length > 0 ||
				fact.answered !== undefined ||
				fact.question !== undefined
			)
				facts.push(fact);
		}
		for (const fact of facts.toReversed()) back(fact);
	}
	return { from: (cut) => newestFirst.slice(0, opened.get(cut) ?? 0).toReversed(), questions };
}
