import { Value } from "typebox/value";
import { describe, expect, it } from "vitest";
import {
	formatModelAnswer,
	formatResultText,
	formatUserMessage,
} from "../../../src/core/extensions/builtin/ask-user/format.ts";
import {
	AskUserSchemaError,
	type AskUserVariant,
	CLAUDE_PARAMS,
	CODEX_PARAMS,
	type QuestionRequest,
	type QuestionResponse,
	toCanonical,
	withPresentNames,
} from "../../../src/core/extensions/builtin/ask-user/schema.ts";

const QUESTIONS: QuestionRequest["questions"] = [
	{
		id: "q1",
		header: "Approve",
		question: "Write the plan now?",
		options: [{ label: "Yes" }, { label: "No" }],
		multiSelect: false,
	},
];
const VARIANTS: AskUserVariant[] = ["codex", "claude"];
const CODEX_ARGS = {
	questions: [
		{
			id: "approve",
			header: "Approve",
			question: "Write the plan now?",
			options: [
				{ label: "Yes", description: "Write it." },
				{ label: "No", description: "Do not write it." },
			],
		},
	],
	wait_for_answer: true,
};
const CLAUDE_ARGS = {
	questions: [
		{
			header: "Approve",
			question: "Write the plan now?",
			options: [{ label: "Yes" }, { label: "No" }],
			multiSelect: false,
		},
	],
	waitForAnswer: true,
};

const noAnswer: Record<string, QuestionResponse> = {
	timed_out: { status: "timed_out", answers: {}, unanswered: ["q1"], autoResolvedAfterMs: 60_000 },
	timed_out_with_draft: {
		status: "timed_out",
		answers: { q1: { selected: ["Yes"] } },
		unanswered: [],
		autoResolvedAfterMs: 60_000,
	},
	cancelled: { status: "cancelled", answers: {}, unanswered: ["q1"] },
	"orphaned-after-restart": { status: "orphaned-after-restart", answers: {}, unanswered: ["q1"] },
	unavailable: { status: "unavailable", answers: {}, unanswered: ["q1"] },
};

describe("senpi#2949 a question that gates an action", () => {
	it.each(Object.entries(noAnswer))(
		"never tells the model to proceed when a required question ends %s",
		(_label, response) => {
			// given a required question that settled without an answer
			for (const variant of VARIANTS) {
				// when the tool result and the late-answer frame are rendered
				const text = formatResultText(variant, response, QUESTIONS, true);
				const modelText = formatModelAnswer(response, "req-1", QUESTIONS, true).text;
				const frame = formatUserMessage(response, "req-1", QUESTIONS, true);
				const frameText = typeof frame === "string" ? frame : frame.map((block) => block.text).join("\n");

				// then the person-facing text, the model-facing tool result and the frame all refuse, and none invites best judgment
				for (const rendered of [text, modelText, frameText]) {
					expect(rendered).toContain("do not take the action it gates");
					expect(rendered).not.toMatch(/best judgment/i);
					expect(rendered).not.toMatch(/continue the work/i);
				}
			}
		},
	);

	it("reports a selection made before going idle, but not as an answer", () => {
		// given a required question that timed out after the user had picked an option
		const text = formatResultText("claude", noAnswer.timed_out_with_draft, QUESTIONS, true);

		// then the selection is visible and explicitly not an answer
		expect(text).toContain("Approve: Yes");
		expect(text).toContain("not an answer");
		expect(text).toContain("do not take the action it gates");
	});

	it("keeps the optional question's continuation policy on timeout", () => {
		// given the same settlements on an ordinary question
		const expected: Record<string, string> = {
			timed_out:
				"The user did not answer within 1 minute.\nContinue the work to completion on your best judgment; do not ask this question again this turn.",
			timed_out_with_draft:
				"The user did not answer within 1 minute.\nBefore going idle the user had selected: Approve: Yes\nContinue the work to completion on your best judgment; do not ask this question again this turn.",
			cancelled: "The user dismissed the question.",
			"orphaned-after-restart":
				"The pending question could not be resumed after a restart; continue on best judgment.",
			unavailable: "This session has no user attached (subagent or headless); decide on best judgment.",
		};

		// then only the timeout calls for continuing without asking again this turn
		for (const [label, response] of Object.entries(noAnswer)) {
			expect(formatResultText("codex", response, QUESTIONS, false)).toBe(expected[label]);
		}
	});

	it("reports an English timeout and leaves the required action pending", () => {
		// given a required question that timed out
		const text = formatResultText("claude", noAnswer.timed_out, QUESTIONS, true);

		expect(text).toBe(
			"The user did not answer within 1 minute.\nNo answer: do not take the action it gates. Keep that action pending and end the turn.",
		);
	});

	// senpi#9850 renamed the parameter; a call under its old name still has to pass the schema and gate the action.
	it.each(["present", "old"])(
		"accepts the optional required flag under its %s name and carries it on the request",
		(age) => {
			// given calls that mark the question as required
			const codex = { ...CODEX_ARGS, [age === "old" ? "required" : "answer_required"]: true };
			const claude = { ...CLAUDE_ARGS, [age === "old" ? "required" : "answerRequired"]: true };

			// then the prepared arguments pass the schemas and the canonical request carries the flag
			expect(Value.Check(CODEX_PARAMS, withPresentNames("codex", codex))).toBe(true);
			expect(Value.Check(CLAUDE_PARAMS, withPresentNames("claude", claude))).toBe(true);
			expect(toCanonical("codex", codex).required).toBe(true);
			expect(toCanonical("claude", claude).required).toBe(true);
		},
	);

	it("gates the action when either name says so", () => {
		for (const flags of [
			{ required: true, answerRequired: false },
			{ required: false, answerRequired: true },
		])
			expect(toCanonical("claude", { ...CLAUDE_ARGS, ...flags }).required).toBe(true);
	});

	it("leaves the flag out of a request that does not set it, and refuses one that is not a boolean", () => {
		expect("required" in toCanonical("codex", CODEX_ARGS)).toBe(false);
		for (const name of ["required", "answerRequired"])
			expect(() => toCanonical("claude", { ...CLAUDE_ARGS, [name]: "yes" })).toThrow(AskUserSchemaError);
	});
});
