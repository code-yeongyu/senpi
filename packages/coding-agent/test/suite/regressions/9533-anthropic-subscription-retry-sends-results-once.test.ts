import type { Api, AssistantMessage, Context, Model, ToolResultMessage } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	overrideSdkBoundary,
	type SdkQuery,
} from "../../../src/core/extensions/builtin/anthropic-subscription/sdk-boundary.ts";
import { forgetBinding } from "../../../src/core/extensions/builtin/anthropic-subscription/session-reattach.ts";
import {
	closeSession,
	overrideSessionRegistryBoundary,
} from "../../../src/core/extensions/builtin/anthropic-subscription/session-registry.ts";
import { streamAnthropicSubscription } from "../../../src/core/extensions/builtin/anthropic-subscription/stream.ts";
import {
	installSingleAccountLane,
	resetScriptedSdk,
	ScriptedResidentQuery,
	sdkMessage,
} from "../../helpers/anthropic-subscription-scripted-sdk.ts";

/**
 * senpi#9533: a failed request leaves its messages in Claude Code's transcript. Whatever the next request carries, it
 * must continue from before that turn, or the model reads the failed turn's messages twice.
 */

const SESSION_ID = "issue-9533-retry-sends-results-once";
const MARKS = /first prompt|output of t\d|late reminder|second prompt|edited prompt/g;

const model: Model<Api> = {
	id: "claude-test",
	name: "Claude test",
	api: "claude-sdk-oauth",
	provider: "anthropic-subscription",
	baseUrl: "claude-sdk-oauth",
	reasoning: true,
	input: ["text"],
	cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3 },
	contextWindow: 200_000,
	maxTokens: 8_192,
};

type Row = { uuid: string; text: string };

/**
 * Keeps one transcript per Claude Code session as the CLI does: a resume continues it, a fork copies it up to the given
 * row, and a submitted message stays in it even when its request fails. Returns what the model read on each request.
 */
function installTranscriptSdk(failingRequest: number): string[][] {
	const transcripts = new Map<string, Row[]>();
	const read: string[][] = [];
	const query: SdkQuery = ({ prompt, options }) => {
		if (typeof prompt === "string") throw new Error("Expected streaming input");
		const inherited = transcripts.get(options?.resume ?? "") ?? [];
		const cut = inherited.findIndex((row) => row.uuid === options?.resumeSessionAt);
		const rows = options?.forkSession ? inherited.slice(0, cut + 1) : inherited;
		const forkId = options?.forkSession ? `fork-${read.length + 1}` : undefined;
		const handle: ScriptedResidentQuery = new ScriptedResidentQuery(
			prompt,
			(submittedId, userUuid) => {
				const sessionId = forkId ?? submittedId;
				transcripts.set(sessionId, rows);
				const content = handle.submitted.at(-1)?.message.content ?? [];
				const text =
					typeof content === "string"
						? content
						: content.map((block) => (block.type === "text" ? block.text : "")).join("");
				rows.push({ uuid: userUuid, text });
				read.push(rows.flatMap((row) => row.text.match(MARKS) ?? []));
				const init = sdkMessage({ type: "system", subtype: "init", session_id: sessionId });
				const result = { type: "result", user_message_uuid: userUuid, session_id: sessionId };
				if (read.length === failingRequest) {
					return [init, sdkMessage({ ...result, subtype: "error_during_execution", errors: ["API Error: 500"] })];
				}
				const answer = `answer-${read.length}`;
				rows.push({ uuid: answer, text: "" });
				const assistantRow = sdkMessage({
					type: "assistant",
					message: { role: "assistant", content: [] },
					parent_tool_use_id: null,
					uuid: answer,
					session_id: sessionId,
				});
				return [init, assistantRow, sdkMessage({ ...result, subtype: "success", result: "ok" })];
			},
			options,
		);
		return handle;
	};
	overrideSdkBoundary({ query });
	overrideSessionRegistryBoundary({ queryFactory: query });
	return read;
}

const user = (content: string, timestamp: number) => ({ role: "user" as const, content, timestamp });
const toolResult = (id: string): ToolResultMessage => ({
	role: "toolResult",
	toolCallId: id,
	toolName: "bash",
	content: [{ type: "text", text: `output of ${id}` }],
	isError: false,
	timestamp: 3,
});
const calls: AssistantMessage = {
	role: "assistant",
	content: ["t1", "t2"].map((id) => ({ type: "toolCall", id, name: "bash", arguments: { command: `echo ${id}` } })),
	api: "claude-sdk-oauth",
	provider: "anthropic-subscription",
	model: model.id,
	usage: {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
	stopReason: "toolUse",
	timestamp: 2,
};

function runTurn(messages: Context["messages"]): Promise<AssistantMessage> {
	return streamAnthropicSubscription(
		model,
		{ messages },
		{ cwd: process.cwd(), sessionId: SESSION_ID, streamKind: "main" as const },
	).result();
}

const prompt = user("first prompt", 1);
const results = [toolResult("t1"), toolResult("t2")];
const reminder = user("late reminder", 4);

beforeEach(installSingleAccountLane);

afterEach(() => {
	closeSession(SESSION_ID, "test_cleanup");
	forgetBinding(SESSION_ID);
	resetScriptedSdk();
});

describe("issue #9533: the request after a failed one carries each message once", () => {
	it.each([
		{
			next: "the same turn",
			failed: results,
			retried: results,
			expected: ["output of t1", "output of t2"],
		},
		{
			next: "a message appended after the results",
			failed: results,
			retried: [...results, reminder],
			expected: ["output of t1", "output of t2", "late reminder"],
		},
		{
			next: "a message placed before the results",
			failed: results,
			retried: [reminder, ...results],
			expected: ["late reminder", "output of t1", "output of t2"],
		},
		{
			next: "another message in place of the failed one",
			failed: [user("second prompt", 3)],
			retried: [user("edited prompt", 5)],
			expected: ["edited prompt"],
		},
	])("when it brings $next", async ({ failed, retried, expected }) => {
		const read = installTranscriptSdk(2);
		await runTurn([prompt]);
		expect((await runTurn([prompt, calls, ...failed])).stopReason).toBe("error");

		expect((await runTurn([prompt, calls, ...retried])).stopReason).toBe("stop");

		expect(read).toHaveLength(3);
		expect(read[2]).toEqual(["first prompt", ...expected]);
	});
});
