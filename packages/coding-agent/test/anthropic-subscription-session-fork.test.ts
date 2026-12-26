import type { Api, AssistantMessage, Context, Model, Tool } from "@earendil-works/pi-ai";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { overrideAuthLaneBoundary } from "../src/core/extensions/builtin/anthropic-subscription/auth-lane.ts";
import {
	type Options,
	overrideSdkBoundary,
	type SDKMessage,
	type SdkQuery,
} from "../src/core/extensions/builtin/anthropic-subscription/sdk-boundary.ts";
import { getBinding } from "../src/core/extensions/builtin/anthropic-subscription/session-reattach.ts";
import {
	closeSession,
	getSession,
	overrideSessionRegistryBoundary,
} from "../src/core/extensions/builtin/anthropic-subscription/session-registry.ts";
import { registerSessionRegistry } from "../src/core/extensions/builtin/anthropic-subscription/session-registry-wiring.ts";
import {
	NATIVE_COMPACTION_WHILE_SENPI_OWNS,
	streamAnthropicSubscription,
} from "../src/core/extensions/builtin/anthropic-subscription/stream.ts";
import {
	installSingleAccountLane,
	resetScriptedSdk,
	ScriptedResidentQuery,
	sdkMessage,
	type TurnScript,
} from "./helpers/anthropic-subscription-scripted-sdk.ts";

const SESSION_ID = "issue-9600-session-fork";
const model: Model<Api> = {
	id: "claude-opus-5-6",
	name: "Claude test",
	api: "claude-sdk-oauth",
	provider: "anthropic-subscription",
	baseUrl: "claude-sdk-oauth",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 8_192,
};
const tools: Tool[] = [
	{ name: "read", description: "Read a file", parameters: { type: "object", properties: {} } },
	{ name: "lookup", description: "Look something up", parameters: { type: "object", properties: {} } },
];

const answer: TurnScript = (sessionId, userUuid) => [
	sdkMessage({
		type: "assistant",
		message: { id: `message-${userUuid}`, type: "message", role: "assistant", content: [] },
		parent_tool_use_id: null,
		uuid: `assistant-${userUuid}`,
		session_id: sessionId,
	}),
	sdkMessage({
		type: "result",
		subtype: "success",
		result: "ok",
		user_message_uuid: userUuid,
		uuid: `result-${userUuid}`,
		session_id: sessionId,
	}),
];

const user = (content: string, timestamp: number) => ({ role: "user" as const, content, timestamp });
const assistant = (text: string, timestamp: number): AssistantMessage => ({
	role: "assistant",
	content: [{ type: "text", text }],
	api: model.api,
	provider: model.provider,
	model: model.id,
	usage: {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
	stopReason: "stop",
	timestamp,
});
const conversation = [user("one", 1), assistant("a1", 2), user("two", 3), assistant("a2", 4)];

let resident: Options[];
let forks: { options: Options; prompt: string }[];
let forkAnswer: (fork: number) => AsyncIterable<SDKMessage>;
let onForkClosed: (fork: number) => void;

const text = sdkMessage({ type: "result", subtype: "success", result: "the summary" });

beforeEach(() => {
	resident = [];
	forks = [];
	onForkClosed = () => {};
	forkAnswer = async function* () {
		yield text;
	};
	overrideAuthLaneBoundary({ createStore: () => new InMemoryCredentialStore(), env: () => ({ PATH: "/usr/bin" }) });
	const residentQuery: SdkQuery = ({ prompt, options = {} }) => {
		if (typeof prompt === "string") throw new Error("Expected streaming input");
		resident.push(options);
		return new ScriptedResidentQuery(prompt, answer);
	};
	let started = 0;
	const forkQuery: SdkQuery = ({ prompt, options = {} }) => {
		const number = ++started;
		return {
			async *[Symbol.asyncIterator](): AsyncGenerator<SDKMessage> {
				if (typeof prompt === "string") throw new Error("Expected streaming input");
				for await (const message of prompt)
					forks.push({ options, prompt: JSON.stringify(message.message.content) });
				yield* forkAnswer(forks.length);
			},
			async interrupt() {},
			close() {
				onForkClosed(number);
			},
		};
	};
	overrideSdkBoundary({ query: forkQuery, createSdkMcpServer: () => ({}) as never });
	overrideSessionRegistryBoundary({ queryFactory: residentQuery });
});

afterEach(() => {
	closeSession(SESSION_ID, "test_cleanup");
	resetScriptedSdk();
	vi.unstubAllEnvs();
});

const base = { cwd: process.cwd(), sessionId: SESSION_ID, reasoning: "medium" as const };
const context = (messages: Context["messages"]): Context => ({ systemPrompt: "system", messages, tools });

async function twoTurns(): Promise<void> {
	for (const length of [1, 3])
		await streamAnthropicSubscription(model, context(conversation.slice(0, length)), {
			...base,
			streamKind: "main",
		}).result();
}

const askFork = (
	messages: Context["messages"],
	options: { reasoning?: "low"; signal?: AbortSignal } = {},
	changed: { model?: Model<Api>; context?: Partial<Context> } = {},
) =>
	streamAnthropicSubscription(
		changed.model ?? model,
		{ ...context(messages), ...changed.context },
		{
			...base,
			...options,
			streamKind: "auxiliary",
			forkSession: true,
		},
	).result();

/** Moves the session to another branch the way `/tree` does, and returns how to send it a further session event. */
async function moveToOtherBranch(): Promise<(event: string) => Promise<void>> {
	const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
	registerSessionRegistry({ on: (name: string, handler: never) => handlers.set(name, handler) } as never);
	const sessionManager = { getSessionId: () => SESSION_ID, getSessionFile: () => undefined };
	const send = async (name: string, event: object = {}) => {
		await handlers.get(name)?.(event, { sessionManager });
	};
	await send("session_tree", { oldLeafId: "answered-again", newLeafId: "first-answer" });
	return send;
}

describe("a forked question on the Claude subscription lane (senpi#9600)", () => {
	it("resumes the resident transcript at its last answer with the turn's options and sends only the question", async () => {
		await twoTurns();
		const entry = getSession(SESSION_ID);
		const result = await askFork([...conversation, user("summarize", 5)]);

		expect(result.stopReason).toBe("stop");
		expect(forks).toHaveLength(1);
		const [fork] = forks;
		expect(fork?.options).toMatchObject({
			resume: entry?.sdkSessionId,
			resumeSessionAt: entry?.assistantUuidByIndex.get(2),
			forkSession: true,
			persistSession: false,
			maxTurns: 1,
		});
		const [turn] = resident;
		expect(turn?.effort).toBe("medium");
		expect(fork?.options).toMatchObject({
			tools: turn?.tools,
			effort: turn?.effort,
			thinking: turn?.thinking,
			systemPrompt: turn?.systemPrompt,
		});
		expect(fork?.prompt).toContain("summarize");
		expect(fork?.prompt).not.toContain("two");
	});

	it.each(["stays open", "is closed by a new thinking level"])(
		"does not summarize an answer the user went back from when the process %s",
		async (process) => {
			await twoTurns();
			const send = await moveToOtherBranch();
			if (process !== "stays open") {
				await send("thinking_level_select");
				expect(getSession(SESSION_ID)).toBeUndefined();
				expect(getBinding(SESSION_ID)).toBeDefined();
			}
			// The transcript holds the other answer to "two", and only answers tell the branches apart.
			const chosen = [...conversation.slice(0, 3), assistant("the first answer", 4)];
			const result = await askFork([...chosen, user("summarize", 5)]);
			expect(result.errorMessage).toContain("No Claude Code session to fork");
			expect(forks).toEqual([]);
		},
	);

	it("sends the prompt and tools as the turn does after a tool was added", async () => {
		const added: Tool = { name: "late", description: "Added later", parameters: { type: "object", properties: {} } };
		await streamAnthropicSubscription(model, context(conversation.slice(0, 1)), {
			...base,
			streamKind: "main",
		}).result();
		const grown = { tools: [...tools, added] };
		await streamAnthropicSubscription(
			model,
			{ ...context(conversation.slice(0, 3)), ...grown },
			{ ...base, streamKind: "main" },
		).result();
		await askFork([...conversation, user("summarize", 5)], {}, { context: grown });
		expect(forks).toHaveLength(1);
		expect(forks[0]?.options.systemPrompt).toEqual(resident.at(-1)?.systemPrompt);
	});

	it("leaves the resident session as it was", async () => {
		await twoTurns();
		const entry = getSession(SESSION_ID);
		const before = { sdkSessionId: entry?.sdkSessionId, sentCount: entry?.sentCount, generation: entry?.generation };
		await askFork([...conversation, user("summarize", 5)]);
		expect(getSession(SESSION_ID)).toMatchObject(before);
		expect(resident).toHaveLength(1);
	});

	it("keeps the session's binding when Claude Code compacts inside the fork", async () => {
		await twoTurns();
		const binding = getBinding(SESSION_ID);
		expect(binding).toBeDefined();
		forkAnswer = async function* () {
			yield sdkMessage({
				type: "system",
				subtype: "compact_boundary",
				uuid: "native-boundary",
				compact_metadata: { trigger: "auto", pre_tokens: 190_000, post_tokens: 20_000 },
			});
			yield text;
		};
		const result = await askFork([...conversation, user("summarize", 5)]);
		expect(result.errorMessage).toBe(NATIVE_COMPACTION_WHILE_SENPI_OWNS);
		expect(getBinding(SESSION_ID)).toEqual(binding);
	});

	it("sends nothing when resuming is switched off", async () => {
		await twoTurns();
		vi.stubEnv("SENPI_CLAUDE_SDK_OAUTH_RESUME", "off");
		const result = await askFork([...conversation, user("summarize", 5)]);
		expect(result.errorMessage).toContain("No Claude Code session to fork");
		expect(forks).toHaveLength(0);
	});

	it("ends at the answer when the forked process stays", async () => {
		await twoTurns();
		forkAnswer = async function* () {
			yield text;
			await new Promise(() => {});
		};
		const result = await askFork([...conversation, user("summarize", 5)]);
		expect(result.stopReason).toBe("stop");
	});

	it("closes the process of a retried fork when the question is aborted", async () => {
		await installSingleAccountLane();
		overrideAuthLaneBoundary({ sleep: async () => {} });
		await twoTurns();
		const abort = new AbortController();
		const closed = Promise.withResolvers<void>();
		forkAnswer = async function* (fork) {
			if (fork === 1) throw new Error("overloaded");
			abort.abort();
			await closed.promise;
			yield text;
		};
		onForkClosed = (fork) => {
			if (fork === 2) closed.resolve();
		};
		const result = await askFork([...conversation, user("summarize", 5)], { signal: abort.signal });
		expect(result.stopReason).toBe("aborted");
		expect(forks).toHaveLength(2);
	});

	it.each([
		["no turn was answered yet", false, [user("summarize", 5)], {}, {}],
		["the effort differs", true, [...conversation, user("summarize", 5)], { reasoning: "low" as const }, {}],
		["an earlier message differs", true, [user("other", 1), ...conversation.slice(1), user("summarize", 5)], {}, {}],
		[
			"the conversation holds an answer the transcript lacks",
			true,
			[...conversation, user("three", 5), assistant("a3", 6), user("summarize", 7)],
			{},
			{},
		],
		["the prompt differs", true, [...conversation, user("summarize", 5)], {}, { context: { systemPrompt: "other" } }],
		["the tools differ", true, [...conversation, user("summarize", 5)], {}, { context: { tools: tools.slice(1) } }],
		[
			"the model differs",
			true,
			[...conversation, user("summarize", 5)],
			{},
			{ model: { ...model, id: "claude-sonnet-5" } },
		],
	])("ends with an error and sends nothing when %s", async (_reason, answered, messages, options, changed) => {
		if (answered) await twoTurns();
		const result = await askFork(messages, options, changed);
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("No Claude Code session to fork");
		expect(forks).toEqual([]);
	});
});
