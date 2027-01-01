import type { Api, AssistantMessage, Context, Model, ToolResultMessage } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	overrideSdkBoundary,
	type SDKMessage,
	type SDKUserMessage,
	type SdkQuery,
	type SessionMessage,
} from "../../../src/core/extensions/builtin/anthropic-subscription/sdk-boundary.ts";
import { forgetBinding } from "../../../src/core/extensions/builtin/anthropic-subscription/session-reattach.ts";
import {
	closeSession,
	overrideSessionRegistryBoundary,
} from "../../../src/core/extensions/builtin/anthropic-subscription/session-registry.ts";
import { streamAnthropicSubscription } from "../../../src/core/extensions/builtin/anthropic-subscription/stream.ts";
import {
	installScriptedSdk,
	installSingleAccountLane,
	resetScriptedSdk,
	ScriptedResidentQuery,
	sdkMessage,
	type TurnScript,
} from "../../helpers/anthropic-subscription-scripted-sdk.ts";

/**
 * senpi#6700: Claude Code writes the host's denial of a tool call as the user row after the assistant row. A fork at
 * the assistant row leaves that row behind, and Claude Code then tells the model the tool result is missing although
 * the host ran the tool.
 */

const SESSION_ID = "issue-6700-fork-keeps-denial";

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

type Row = { uuid: string; type: "assistant" | "user"; content: unknown[]; parent?: string };

const textRow: Row = { uuid: "answer", type: "assistant", content: [{ type: "text", text: "a1" }] };
const callRow = (id: string): Row => ({
	uuid: `call-${id}`,
	type: "assistant",
	content: [{ type: "tool_use", id, name: "Bash", input: { command: `echo ${id}` } }],
});
const denialRow = (id: string, parent?: string): Row => ({
	uuid: `denial-${id}`,
	type: "user",
	content: [{ type: "tool_result", tool_use_id: id, content: "host handoff", is_error: true }],
	parent,
});

function toSdkMessage(row: Row, sessionId: string): SDKMessage {
	return sdkMessage({
		type: row.type,
		message: { role: row.type, content: row.content },
		parent_tool_use_id: row.parent ?? null,
		uuid: row.uuid,
		session_id: sessionId,
	});
}

function assistant(content: AssistantMessage["content"], timestamp: number): AssistantMessage {
	return {
		role: "assistant",
		content,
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
		stopReason: content.some((block) => block.type === "toolCall") ? "toolUse" : "stop",
		timestamp,
	};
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

function submittedText(message: SDKUserMessage | undefined): string {
	const content = message?.message.content ?? [];
	if (typeof content === "string") return content;
	return content.map((block) => (block.type === "text" ? block.text : "")).join("");
}

/** Plays `answers` in order, then text answers. */
const playAnswers =
	(answers: readonly (readonly Row[])[]): TurnScript =>
	(sessionId, userUuid, submission) => [
		...(answers[submission - 1] ?? [{ ...textRow, uuid: `later-${submission}` }]).map((row) =>
			toSdkMessage(row, sessionId),
		),
		sdkMessage({
			type: "result",
			subtype: "success",
			result: "ok",
			user_message_uuid: userUuid,
			uuid: `result-${userUuid}`,
			session_id: sessionId,
		}),
	];

const calling = (...ids: string[]): AssistantMessage =>
	assistant(
		ids.map((id) => ({ type: "toolCall", id, name: "bash", arguments: { command: `echo ${id}` } })),
		2,
	);

async function runTurns(histories: readonly Context["messages"][]): Promise<void> {
	for (const messages of histories) {
		await streamAnthropicSubscription(
			model,
			{ messages },
			{ cwd: process.cwd(), sessionId: SESSION_ID, streamKind: "main" as const },
		).result();
	}
}

const prompt = user("first prompt", 1);
const reminder = user("late reminder", 3);
const closing = [assistant([{ type: "text", text: "done" }], 4), user("next prompt", 5)];

beforeEach(async () => {
	await installSingleAccountLane();
	process.env.SENPI_CLAUDE_SDK_OAUTH_REPLAY = "flat";
});

afterEach(() => {
	delete process.env.SENPI_CLAUDE_SDK_OAUTH_REPLAY;
	closeSession(SESSION_ID, "test_cleanup");
	forgetBinding(SESSION_ID);
	resetScriptedSdk();
});

describe("issue #6700: a fork after a tool call keeps the call's denial", () => {
	it.each([
		{ answer: "text only", rows: [textRow], calls: [], anchor: "answer" },
		{ answer: "one call", rows: [callRow("t1"), denialRow("t1")], calls: ["t1"], anchor: "denial-t1" },
		{
			answer: "several calls denied over several rows",
			rows: [
				callRow("t1"),
				callRow("t2"),
				denialRow("t1"),
				callRow("t3"),
				denialRow("t2"),
				denialRow("t3"),
				denialRow("nested", "t1"),
			],
			calls: ["t1", "t2", "t3"],
			anchor: "denial-t3",
		},
	])("forks at the last row of the answer: $answer", async ({ rows, calls, anchor }) => {
		const queries = installScriptedSdk(playAnswers([rows]));
		const answer = calls.length === 0 ? assistant([{ type: "text", text: "a1" }], 2) : calling(...calls);
		const next = calls.length === 0 ? [user("two", 3)] : calls.map(toolResult);
		await runTurns([[prompt], [prompt, answer, ...next], [prompt, answer, reminder, ...next, ...closing]]);

		expect(queries).toHaveLength(2);
		expect(queries[1]?.options).toMatchObject({ forkSession: true, resumeSessionAt: anchor });
		const resent = submittedText(queries[1]?.submitted[0]);
		expect(resent).toContain("late reminder");
		expect(resent.match(/output of t\d/g) ?? []).toEqual(calls.map((id) => `output of ${id}`));
	});

	it("re-sends only the tail, not the conversation, when Claude Code rejects the newest denial row", async () => {
		const rows = [callRow("t1"), denialRow("t1"), callRow("t2"), denialRow("t2")];
		const script = playAnswers([rows.slice(0, 2), rows.slice(2)]);
		const queries: ScriptedResidentQuery[] = [];
		const queryFactory: SdkQuery = ({ prompt: input, options }) => {
			if (typeof input === "string") throw new Error("Expected streaming input");
			const query = new ScriptedResidentQuery(input, script, options);
			queries.push(query);
			if (options?.resumeSessionAt !== "denial-t2") return query;
			const rejection = new Error("No message found with message.uuid of: denial-t2");
			return Object.assign(query, { initializationResult: () => Promise.reject(rejection) });
		};
		overrideSessionRegistryBoundary({ queryFactory });
		overrideSdkBoundary({
			getSessionMessages: async (sessionId) =>
				rows.slice(0, 3).map((row) => toSdkMessage(row, sessionId) as SessionMessage),
		});
		const history = [prompt, calling("t1"), toolResult("t1"), calling("t2")];
		await runTurns([
			[prompt],
			history.slice(0, 3),
			[...history, toolResult("t2")],
			[...history, reminder, toolResult("t2"), ...closing],
		]);

		expect(queries.map((query) => query.options?.resumeSessionAt)).toEqual([undefined, "denial-t2", "denial-t1"]);
		const resent = submittedText(queries[2]?.submitted[0]);
		expect(resent).not.toContain("first prompt");
		expect(resent.match(/output of t\d|late reminder|next prompt/g)).toEqual([
			"output of t1",
			"late reminder",
			"output of t2",
			"next prompt",
		]);
	});
});
