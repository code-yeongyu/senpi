import { type Static, Type } from "typebox";
import { Compile } from "typebox/compile";
import type { SessionEntry } from "../../../session-manager.ts";
import { TOOL_NAMES } from "./family.ts";
import { ASK_USER_QUESTION_ENTRY } from "./notify.ts";
import type { QuestionRequest } from "./schema.ts";

const SAVED_QUESTION = Type.Object({
	askedAtMs: Type.Number({ minimum: 0 }),
	timeoutMs: Type.Number({ exclusiveMinimum: 0 }),
	waitForAnswer: Type.Boolean(),
	required: Type.Boolean(),
	questions: Type.Array(
		Type.Object({
			id: Type.String({ minLength: 1 }),
			header: Type.String({ minLength: 1 }),
			question: Type.String({ minLength: 1 }),
			options: Type.Array(
				Type.Object({ label: Type.String({ minLength: 1 }), description: Type.Optional(Type.String()) }),
			),
			multiSelect: Type.Boolean(),
		}),
		{ minItems: 1 },
	),
});
const validateSavedQuestion = Compile(SAVED_QUESTION);

/** A question as it was put to the user, kept in the session file when it opens. A restart restores it from here. */
export type SavedQuestion = Static<typeof SAVED_QUESTION>;

export function saveQuestion(request: QuestionRequest, askedAtMs: number): SavedQuestion {
	const { questions, timeoutMs, waitForAnswer } = request;
	return { askedAtMs, timeoutMs, waitForAnswer, required: request.required === true, questions };
}

/** The question `entry` keeps, by its request id: undefined for other entries, `"unreadable"` for a damaged or older one. */
export function savedQuestionOf(
	entry: SessionEntry,
): [requestId: string, saved: SavedQuestion | "unreadable"] | undefined {
	if (entry.type !== "custom" || entry.customType !== ASK_USER_QUESTION_ENTRY) return undefined;
	const data = entry.data;
	if (typeof data !== "object" || data === null) return undefined;
	const requestId: unknown = Reflect.get(data, "requestId");
	if (typeof requestId !== "string") return undefined;
	const saved: unknown = Reflect.get(data, "asked");
	return [requestId, validateSavedQuestion.Check(saved) ? saved : "unreadable"];
}

/** Whether no answer to this question refuses the action behind it: a question nobody can read back counts as one. */
export function gatesAction(saved: SavedQuestion | "unreadable" | undefined): boolean {
	return typeof saved !== "object" || saved.required;
}

/** What the result of a tool call that a restart cut adds when that call was a question gating an action. */
export function cutQuestionNote(toolName: string, saved: SavedQuestion | "unreadable" | undefined): string {
	const isQuestion = Object.values(TOOL_NAMES).some((name) => name === toolName);
	return isQuestion && gatesAction(saved)
		? " The question was still open: do not take the action it gates unless an answer to it follows."
		: "";
}
