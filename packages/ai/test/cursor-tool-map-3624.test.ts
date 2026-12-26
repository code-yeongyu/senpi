// Regression for senpi#3624 (oh-my-openagent#14810): Cursor-routed models that are not
// Composer got no account of which tools this client actually advertises, so they called
// Cursor-namespace tool names until a user corrected them.
import { createHash } from "node:crypto";
import http2 from "node:http2";
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { AgentServerMessageSchema, TodoItemSchema } from "../src/api/cursor-agent/gen/agent_pb.ts";
import {
	buildCursorSystemPromptJsons,
	buildMcpToolDefinitions,
	frameConnectMessage,
	stream as streamCursorAgent,
} from "../src/api/cursor-agent.ts";
import { CURSOR_COMPOSER_PROMPT } from "../src/cursor/composer-prompt.ts";
import type { Model } from "../src/model.ts";
import { cleanupSessionResources } from "../src/session-resources.ts";
import type { Context, Tool } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";
import { ClientFrameReader } from "./cursor-agent-exec-lifecycle-harness.ts";

function hostTool(name: string): Tool {
	return { name, description: `${name} tool`, parameters: Type.Object({ value: Type.String() }) };
}

const HOST_TOOLS = ["read", "bash", "grep", "todo", "edit", "eval", "task"].map(hostTool);
const NATIVE_STAND_INS: Record<string, string> = { read: "read", bash: "shell", grep: "grep", todo: "todo" };

function contentsOf(jsons: readonly string[]): string[] {
	return jsons.map((json) => (JSON.parse(json) as { content: string }).content);
}

function assertToolMap(prefix: string): void {
	const mcpNames = buildMcpToolDefinitions(HOST_TOOLS).map((definition) => definition.name);
	expect(mcpNames).toEqual(["edit", "eval", "task"]);
	for (const name of mcpNames) {
		expect(prefix).toContain(name);
	}
	const lines = prefix.split("\n");
	for (const [hostName, nativeName] of Object.entries(NATIVE_STAND_INS)) {
		const line = lines.find((candidate) => candidate.startsWith(`- ${hostName} `));
		expect(line, `missing stand-in line for ${hostName}`).toBeDefined();
		expect(line?.slice(`- ${hostName} `.length)).toContain(nativeName);
	}
	for (const absent of ["ls", "write", "delete"]) {
		expect(lines.some((candidate) => candidate.startsWith(`- ${absent} `))).toBe(false);
	}
}

describe("cursor tool map preamble (senpi#3624)", () => {
	it("gives a non-composer cursor model a tool map built from the advertised tools", () => {
		const contents = contentsOf(buildCursorSystemPromptJsons("Host system prompt.", "claude-4.5-sonnet", HOST_TOOLS));
		expect(contents).toHaveLength(2);
		expect(contents[1]).toBe("Host system prompt.");
		assertToolMap(contents[0]);
	});

	it("puts the same tool map ahead of the composer operating rules", () => {
		const [prefix] = contentsOf(buildCursorSystemPromptJsons("Host system prompt.", "composer-2.6", HOST_TOOLS));
		assertToolMap(prefix);
		const composerRules = CURSOR_COMPOSER_PROMPT.slice(CURSOR_COMPOSER_PROMPT.indexOf("\n\n") + 2);
		expect(prefix.endsWith(composerRules)).toBe(true);
	});
});

const sessionId = "cursor-tool-map-3624";
const todo = create(TodoItemSchema, { id: "t1", content: "Review the change" });
const sessions = new Set<http2.ServerHttp2Session>();
let server: http2.Http2Server | undefined;

function serverFrame(init: Parameters<typeof create<typeof AgentServerMessageSchema>>[1]): Buffer {
	return frameConnectMessage(toBinary(AgentServerMessageSchema, create(AgentServerMessageSchema, init)));
}

async function startCursorSession() {
	const listening = http2.createServer();
	server = listening;
	listening.on("session", (session) => {
		sessions.add(session);
		session.once("close", () => sessions.delete(session));
	});
	await new Promise<void>((resolve) => listening.listen(0, "127.0.0.1", resolve));
	const address = listening.address();
	if (!address || typeof address === "string") throw new Error("Expected a local HTTP/2 port");
	const model: Model<"cursor-agent"> = {
		id: "claude-4.5-sonnet",
		name: "claude-4.5-sonnet",
		api: "cursor-agent",
		provider: "cursor",
		baseUrl: `http://127.0.0.1:${address.port}`,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200000,
		maxTokens: 64000,
	};

	return async (context: Context, modelId = model.id) => {
		const incoming = new Promise<http2.ServerHttp2Stream>((resolve) => listening.once("stream", resolve));
		const result = streamCursorAgent({ ...model, id: modelId }, normalizeContext(context), {
			apiKey: "test-token",
			sessionId,
			signal: new AbortController().signal,
		});
		const stream = await incoming;
		const reader = new ClientFrameReader();
		stream.on("data", (chunk: Buffer) => reader.feed(chunk));
		stream.respond({ ":status": 200, "content-type": "application/connect+proto" });
		const run = await reader.waitFor(() => reader.messages.find((m) => m.message.case === "runRequest"));
		if (run.message.case !== "runRequest" || !run.message.value.conversationState)
			throw new Error("Missing Run state");
		const state = run.message.value.conversationState;

		// Read the leading blob by its wire ID and ask for the catalog the server sees on this turn.
		stream.write(
			serverFrame({
				message: {
					case: "kvServerMessage",
					value: { id: 1, message: { case: "getBlobArgs", value: { blobId: state.rootPromptMessagesJson[0] } } },
				},
			}),
		);
		stream.write(
			serverFrame({
				message: {
					case: "execServerMessage",
					value: { id: 2, execId: "context", message: { case: "requestContextArgs", value: {} } },
				},
			}),
		);
		const blob = await reader.waitFor(() => reader.messages.find((m) => m.message.case === "kvClientMessage"));
		const catalog = await reader.waitFor(() =>
			reader.messages.find(
				(m) => m.message.case === "execClientMessage" && m.message.value.message.case === "requestContextResult",
			),
		);
		if (blob.message.case !== "kvClientMessage" || blob.message.value.message.case !== "getBlobResult")
			throw new Error("Missing prompt blob");
		if (
			catalog.message.case !== "execClientMessage" ||
			catalog.message.value.message.case !== "requestContextResult" ||
			catalog.message.value.message.value.result.case !== "success"
		)
			throw new Error("Missing MCP catalog");
		const tools = catalog.message.value.message.value.result.value.requestContext?.tools;
		const [head] = contentsOf([new TextDecoder().decode(blob.message.value.message.value.blobData)]);
		stream.write(
			serverFrame({
				message: {
					case: "conversationCheckpointUpdate",
					value: {
						rootPromptMessagesJson: state.rootPromptMessagesJson,
						todos: [toBinary(TodoItemSchema, todo)],
						fileStates: { "src/main.ts": Uint8Array.of(1) },
						summaryArchives: [Uint8Array.of(2)],
						subagentStates: { reviewer: { createdTimestampMs: 42n } },
					},
				},
			}),
		);
		stream.end(
			serverFrame({ message: { case: "interactionUpdate", value: { message: { case: "turnEnded", value: {} } } } }),
		);
		expect((await result.result()).stopReason).toBe("stop");
		const todos = state.todos.map((bytes) => fromBinary(TodoItemSchema, bytes));
		return { state, todos, head, catalog: tools?.map((tool) => tool.name) };
	};
}

describe("cursor Run request tool map (senpi#3624)", () => {
	afterEach(async () => {
		cleanupSessionResources(sessionId);
		for (const session of sessions) session.destroy();
		const open = server;
		server = undefined;
		if (open) await new Promise<void>((resolve) => open.close(() => resolve()));
	});

	const initial: Context = {
		systemPrompt: "Host system prompt.",
		tools: HOST_TOOLS,
		messages: [{ role: "user", content: "hello", timestamp: 0 }],
	};

	it("leads the Run request's root prompt with the tool map blob for a non-composer model", async () => {
		const run = await startCursorSession();
		const first = await run(initial);
		assertToolMap(first.head);
		const [prefixJson] = buildCursorSystemPromptJsons(initial.systemPrompt, "claude-4.5-sonnet", HOST_TOOLS);
		expect(Buffer.from(first.state.rootPromptMessagesJson[0])).toEqual(
			createHash("sha256").update(prefixJson).digest(),
		);
		expect(first.catalog).toEqual(["edit", "eval", "task"]);
	});

	it("refreshes the map and MCP catalog without losing a native todo when discovery activates a tool", async () => {
		const run = await startCursorSession();
		const first = await run(initial);
		expect(first.head).not.toContain("lookup_issue");
		expect(first.catalog).not.toContain("lookup_issue");
		const next = await run({
			...initial,
			messages: [
				...initial.messages,
				{ role: "system", content: "", toolsAdded: [hostTool("lookup_issue")], timestamp: 1 },
				{ role: "user", content: "check the issue", timestamp: 2 },
			],
		});
		expect(next.head).toContain("lookup_issue");
		expect(next.catalog).toEqual(["edit", "eval", "task", "lookup_issue"]);
		expect(next.todos).toEqual([todo]);
		expect(Array.from(next.state.fileStates["src/main.ts"])).toEqual([1]);
		expect(next.state.summaryArchives.map((id) => Array.from(id))).toEqual([[2]]);
		expect(next.state.subagentStates["reviewer"]?.createdTimestampMs).toBe(42n);
	});

	it("retains the checkpoint when the tool prefix disappears or returns", async () => {
		const run = await startCursorSession();
		await run(initial);
		const empty = await run({ ...initial, tools: [] });
		expect(empty.head).toBe(initial.systemPrompt);
		expect(empty.catalog).toEqual([]);
		expect(empty.todos).toEqual([todo]);
		expect((await run(initial)).todos).toEqual([todo]);
	});

	it("starts fresh when the host prompt or Composer operating rules change", async () => {
		const run = await startCursorSession();
		await run(initial);
		const changed = { ...initial, systemPrompt: "New host prompt." };
		expect((await run(changed)).todos).toEqual([]);
		expect((await run(changed, "composer-2.6")).todos).toEqual([]);
	});
});
