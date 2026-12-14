import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, AssistantMessage, Context, Message, Model } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import {
	type CacheBreakpointRequest,
	countCacheBreakpoints,
	MAX_ANTHROPIC_CACHE_BREAKPOINTS,
} from "../../../../ai/src/api/anthropic-cache-breakpoints.ts";
import {
	defaultExecutableDeps,
	resolveClaudeCodeExecutable,
} from "../../../src/core/extensions/builtin/anthropic-subscription/executable.ts";
import { forgetBinding } from "../../../src/core/extensions/builtin/anthropic-subscription/session-reattach.ts";
import { closeSession } from "../../../src/core/extensions/builtin/anthropic-subscription/session-registry.ts";
import { streamAnthropicSubscription } from "../../../src/core/extensions/builtin/anthropic-subscription/stream.ts";
import { installAmbientLane, resetScriptedSdk } from "../../helpers/anthropic-subscription-scripted-sdk.ts";
import { claudeCodeChildrenExited, trackClaudeCodeChildren } from "../../helpers/claude-code-child-exit.ts";

// senpi#8628: the real Claude Code binary against a local fake Messages endpoint that records each request body.
// Claude Code fills the four-breakpoint limit itself: two system markers, the last message, and, behind a per-account
// server flag the fake endpoint cannot turn on, one more on the last markable message before it. Every request is
// therefore counted with that gated marker added, as an account with the flag sends it.
const executable = (() => {
	try {
		return resolveClaudeCodeExecutable({ ...defaultExecutableDeps(), env: () => undefined });
	} catch {
		return undefined;
	}
})();

const model: Model<Api> = {
	id: "claude-sonnet-4-5",
	name: "Claude test",
	api: "claude-sdk-oauth",
	provider: "anthropic-subscription",
	baseUrl: "claude-sdk-oauth",
	reasoning: false,
	input: ["text", "image"],
	cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3 },
	contextWindow: 200_000,
	maxTokens: 8_192,
};

type Block = { type: string; text?: string; cache_control?: unknown };
type WireMessage = { role: string; content: string | Block[] };
type WireRequest = CacheBreakpointRequest & { messages: WireMessage[] };

function assistant(content: AssistantMessage["content"], timestamp: number): AssistantMessage {
	const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 };
	return {
		role: "assistant",
		content,
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: { ...zero, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: content.some((block) => block.type === "toolCall") ? "toolUse" : "stop",
		timestamp,
	};
}

function firstTurnAfterInjectedContext(): Context {
	const messages: Message[] = [];
	for (let index = 0; index < 20; index++)
		messages.push({ role: "user", content: `injected context ${index}`, timestamp: index + 1 });
	messages.push({ role: "user", content: "FIRST QUESTION", timestamp: 100 });
	return { systemPrompt: "SYSTEM", messages };
}

function toolTurn(): Message[] {
	return [
		{ role: "user", content: "U1", timestamp: 1 },
		assistant(
			[
				{ type: "text", text: "A1" },
				{ type: "toolCall", id: "toolu_1", name: "read", arguments: {} },
			],
			2,
		),
		{
			role: "toolResult",
			toolCallId: "toolu_1",
			toolName: "read",
			content: [{ type: "text", text: "TR1" }],
			isError: false,
			timestamp: 3,
		},
	];
}

const servers: Server[] = [];
const roots: string[] = [];
const sessionIds: string[] = [];

function sse(text: string): string {
	const event = (name: string, data: unknown) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
	const usage = { input_tokens: 1, output_tokens: 1 };
	const message = { id: "msg_fake", type: "message", role: "assistant", model: model.id, content: [], usage };
	return [
		event("message_start", { type: "message_start", message }),
		event("content_block_start", {
			type: "content_block_start",
			index: 0,
			content_block: { type: "text", text: "" },
		}),
		event("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } }),
		event("content_block_stop", { type: "content_block_stop", index: 0 }),
		event("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage }),
		event("message_stop", { type: "message_stop" }),
	].join("");
}

async function fakeMessagesApi() {
	const requests: WireRequest[] = [];
	const server = createServer((request, response) => {
		let body = "";
		request.on("data", (chunk: Buffer) => {
			body += chunk.toString("utf8");
		});
		request.on("end", () => {
			const parsed = (body ? JSON.parse(body) : {}) as Partial<WireRequest>;
			if (request.method !== "POST" || !request.url?.startsWith("/v1/messages") || !parsed.messages) {
				response.writeHead(200, { "content-type": "application/json" }).end("{}");
				return;
			}
			requests.push(parsed as WireRequest);
			response.writeHead(200, { "content-type": "text/event-stream" }).end(sse("ANSWER"));
		});
	});
	servers.push(server);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests };
}

async function lane(provider: Record<string, unknown>) {
	const api = await fakeMessagesApi();
	const root = mkdtempSync(join(tmpdir(), "senpi-8628-"));
	roots.push(root);
	const cwd = join(root, "work");
	mkdirSync(cwd);
	installAmbientLane({
		PATH: process.env.PATH ?? "",
		HOME: join(root, "home"),
		CLAUDE_CONFIG_DIR: join(root, "claude-config"),
		CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-fake-8628",
		CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
		CLAUDE_CODE_PROMPT_CACHE_TTL: "1h",
	});
	process.env.CLAUDE_CODE_EXECUTABLE = executable;
	trackClaudeCodeChildren();
	writeFileSync(
		join(process.env.SENPI_CODING_AGENT_DIR ?? "", "settings.json"),
		JSON.stringify({ claudeSdkOauthProvider: { tokenInjection: "ambient", ...provider } }),
	);
	const turn = async (context: Context, sessionId: string) => {
		sessionIds.push(sessionId);
		const result = await streamAnthropicSubscription({ ...model, baseUrl: api.url }, context, {
			cwd,
			sessionId,
			streamKind: "main",
			// A managed lane pins this lifetime itself; the ambient lane of this test pins it only when set.
			env: { CLAUDE_CODE_PROMPT_CACHE_TTL: "1h" },
		}).result();
		expect(result.errorMessage).toBeUndefined();
		return result;
	};
	return { requests: api.requests, turn };
}

function blocks(message: WireMessage): Block[] {
	return typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content;
}

/** The last block of the last message before the final one that Claude Code can mark (its gated second marker). */
function gatedMarkerTarget(request: WireRequest): Block | undefined {
	for (let index = request.messages.length - 2; index >= 0; index--) {
		const last = blocks(request.messages[index] as WireMessage).at(-1);
		if (last === undefined) continue;
		if (request.messages[index]?.role === "user") return last;
		if (last.type !== "thinking" && last.type !== "redacted_thinking" && (last.text ?? "x").trim() !== "")
			return last;
	}
	return undefined;
}

function breakpointsWithGatedMarker(request: WireRequest): number {
	const copy = structuredClone(request);
	const target = gatedMarkerTarget(copy);
	if (target !== undefined) target.cache_control ??= { type: "ephemeral", ttl: "1h" };
	return countCacheBreakpoints(copy);
}

afterEach(async () => {
	for (const id of sessionIds.splice(0)) {
		closeSession(id, "test_cleanup");
		forgetBinding(id);
	}
	await claudeCodeChildrenExited();
	resetScriptedSdk();
	await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe.runIf(executable !== undefined)("senpi#8628: Claude Code requests stay within four cache breakpoints", () => {
	it.each([
		["one-shot", { resumeMode: "off" }],
		["resident", {}],
	])("%s lane: a first turn after injected context messages", async (laneName, provider) => {
		const { requests, turn } = await lane(provider);

		await turn(firstTurnAfterInjectedContext(), `first-turn-${laneName}`);

		expect(requests.length).toBeGreaterThan(0);
		for (const request of requests)
			expect(breakpointsWithGatedMarker(request)).toBeLessThanOrEqual(MAX_ANTHROPIC_CACHE_BREAKPOINTS);
	});

	it("one-shot lane: a turn continued after tool results", async () => {
		const { requests, turn } = await lane({ resumeMode: "off" });

		await turn({ systemPrompt: "SYSTEM", messages: toolTurn() }, "continue-turn");

		for (const request of requests)
			expect(breakpointsWithGatedMarker(request)).toBeLessThanOrEqual(MAX_ANTHROPIC_CACHE_BREAKPOINTS);
	});

	it("resident lane: the turn after a seeded first turn", async () => {
		const { requests, turn } = await lane({});
		const context = firstTurnAfterInjectedContext();
		const answer = await turn(context, "resident-follow-up");

		await turn(
			{ ...context, messages: [...context.messages, answer, { role: "user", content: "SECOND", timestamp: 200 }] },
			"resident-follow-up",
		);

		expect(requests).toHaveLength(2);
		for (const request of requests)
			expect(breakpointsWithGatedMarker(request)).toBeLessThanOrEqual(MAX_ANTHROPIC_CACHE_BREAKPOINTS);
	});

	it("one-shot lane: a history ending on an answer keeps senpi's breakpoint where Claude Code's own lands", async () => {
		const { requests, turn } = await lane({ resumeMode: "off" });
		const messages: Message[] = [
			...toolTurn(),
			assistant([{ type: "text", text: "A2" }], 4),
			{ role: "user", content: "U2", timestamp: 5 },
		];

		await turn({ systemPrompt: "SYSTEM", messages }, "answer-tail");

		const request = requests[0] as WireRequest;
		expect(gatedMarkerTarget(request)).toEqual({
			type: "text",
			text: "A2",
			cache_control: { type: "ephemeral", ttl: "1h" },
		});
		expect(breakpointsWithGatedMarker(request)).toBe(MAX_ANTHROPIC_CACHE_BREAKPOINTS);
	});
});
