import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, AssistantMessage, Context, Model } from "@earendil-works/pi-ai";
import {
	type CacheBreakpointRequest,
	countCacheBreakpoints,
	MAX_ANTHROPIC_CACHE_BREAKPOINTS,
} from "../../../ai/src/api/anthropic-cache-breakpoints.ts";
import {
	defaultExecutableDeps,
	resolveClaudeCodeExecutable,
} from "../../src/core/extensions/builtin/anthropic-subscription/executable.ts";
import { forgetBinding } from "../../src/core/extensions/builtin/anthropic-subscription/session-reattach.ts";
import { closeSession } from "../../src/core/extensions/builtin/anthropic-subscription/session-registry.ts";
import { streamAnthropicSubscription } from "../../src/core/extensions/builtin/anthropic-subscription/stream.ts";
import { installAmbientLane, resetScriptedSdk } from "./anthropic-subscription-scripted-sdk.ts";
import { claudeCodeChildrenExited, trackClaudeCodeChildren } from "./claude-code-child-exit.ts";

// The real Claude Code binary against a local fake Messages endpoint that records each request body and refuses the
// cache breakpoints the API refuses (senpi#8628). Claude Code fills the four-breakpoint limit itself: two system
// markers, the last message, and, behind a per-account server flag the fake endpoint cannot turn on, one more on the
// last markable message before it. The endpoint judges every request as an account with that flag sends it.

export const claudeCodeExecutable = (() => {
	try {
		return resolveClaudeCodeExecutable({ ...defaultExecutableDeps(), env: () => undefined });
	} catch {
		return undefined;
	}
})();

export const model: Model<Api> = {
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

export type Block = { type: string; text?: string; cache_control?: { ttl?: string } | null };
export type WireMessage = { role: string; content: string | Block[] };
export type WireRequest = Omit<CacheBreakpointRequest, "messages"> & { messages: WireMessage[] };

/**
 * Where the simulated flag puts Claude Code's second message marker: on the last markable message before the final
 * one (`next-to-last`, the 2.1.337 rule), one message earlier (`moved`, a later CLI that moved the pin), or nowhere
 * (`off`, an account without the flag).
 */
export type GatedMarker = "next-to-last" | "moved" | "off";

export function assistant(content: AssistantMessage["content"], timestamp: number): AssistantMessage {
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

export function blocks(message: WireMessage): Block[] {
	return typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content;
}

/**
 * The block Claude Code's gated marker lands on: the last block of the last message before the final one that it can
 * mark. A user message takes its last block; an assistant its last block unless that is thinking or empty text; a
 * wire `system` entry is skipped, as the CLI skips it.
 */
export function gatedMarkerTarget(request: WireRequest, placement: GatedMarker = "next-to-last"): Block | undefined {
	if (placement === "off") return undefined;
	let skip = placement === "moved" ? 1 : 0;
	for (let index = request.messages.length - 2; index >= 0; index--) {
		const message = request.messages[index] as WireMessage;
		if (message.role === "system") continue;
		const last = blocks(message).at(-1);
		if (last === undefined) continue;
		const markable =
			message.role === "user" ||
			(last.type !== "thinking" && last.type !== "redacted_thinking" && (last.text ?? "x").trim() !== "");
		if (!markable) continue;
		if (skip-- > 0) continue;
		return last;
	}
	return undefined;
}

/** The request as an account with the flag sends it: Claude Code's gated marker added, with its own lifetime. */
export function withGatedMarker(request: WireRequest, placement: GatedMarker = "next-to-last"): WireRequest {
	const copy = structuredClone(request);
	for (const message of copy.messages) message.content = blocks(message);
	const ttl = blocks(copy.messages.at(-1) as WireMessage).at(-1)?.cache_control?.ttl ?? "5m";
	const target = gatedMarkerTarget(copy, placement);
	if (target !== undefined) target.cache_control ??= { type: "ephemeral", ttl } as Block["cache_control"];
	return copy;
}

export function breakpointsWithGatedMarker(request: WireRequest, placement: GatedMarker = "next-to-last"): number {
	return countCacheBreakpoints(withGatedMarker(request, placement));
}

function breakpointRefusal(request: WireRequest): string | undefined {
	const count = countCacheBreakpoints(request);
	if (count > MAX_ANTHROPIC_CACHE_BREAKPOINTS)
		return `A maximum of ${MAX_ANTHROPIC_CACHE_BREAKPOINTS} blocks with cache_control may be provided. Found ${count}.`;
	const marked = (content: unknown): Block[] =>
		(Array.isArray(content) ? (content as Block[]) : []).filter((block) => block.cache_control != null);
	const inOrder = [
		...((request.tools ?? []) as Block[]).filter((tool) => tool.cache_control != null),
		...marked(request.system),
		...request.messages.flatMap((message) => marked(message.content)),
	];
	let shortSeen = false;
	for (const block of inOrder) {
		const long = block.cache_control?.ttl === "1h";
		if (long && shortSeen)
			return "cache_control.ttl: a ttl='1h' cache_control block must not come after a ttl='5m' cache_control block. Note that blocks are processed in the following order: `tools`, `system`, `messages`.";
		shortSeen ||= !long;
	}
	return undefined;
}

type FakeToolCall = { id: string; name: string; input: Record<string, unknown> };

function toolCallSse(call: FakeToolCall): string {
	const event = (name: string, data: unknown) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
	const usage = { input_tokens: 1, output_tokens: 1 };
	const message = { id: `msg_${call.id}`, type: "message", role: "assistant", model: model.id, content: [], usage };
	const delta = { type: "input_json_delta", partial_json: JSON.stringify(call.input) };
	return [
		event("message_start", { type: "message_start", message }),
		event("content_block_start", {
			type: "content_block_start",
			index: 0,
			content_block: { type: "tool_use", id: call.id, name: call.name, input: {} },
		}),
		event("content_block_delta", { type: "content_block_delta", index: 0, delta }),
		event("content_block_stop", { type: "content_block_stop", index: 0 }),
		event("message_delta", { type: "message_delta", delta: { stop_reason: "tool_use" }, usage }),
		event("message_stop", { type: "message_stop" }),
	].join("");
}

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

export type FakeMessagesApiOptions = {
	gatedMarker?: GatedMarker;
	refuseAll?: boolean;
	/** Tool calls the model makes, one per request in order; every later request is answered with text. */
	toolCalls?: readonly FakeToolCall[];
};

const servers: Server[] = [];
const roots: string[] = [];
const sessionIds: string[] = [];

async function fakeMessagesApi(options: FakeMessagesApiOptions) {
	const requests: WireRequest[] = [];
	const refused: number[] = [];
	const toolCalls = [...(options.toolCalls ?? [])];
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
			const refusal = options.refuseAll
				? "A maximum of 4 blocks with cache_control may be provided. Found 5."
				: breakpointRefusal(withGatedMarker(parsed as WireRequest, options.gatedMarker));
			if (refusal !== undefined) {
				refused.push(requests.length - 1);
				const error = { type: "invalid_request_error", message: refusal };
				response
					.writeHead(400, { "content-type": "application/json" })
					.end(JSON.stringify({ type: "error", error }));
				return;
			}
			const call = toolCalls.shift();
			response
				.writeHead(200, { "content-type": "text/event-stream" })
				.end(call === undefined ? sse("ANSWER") : toolCallSse(call));
		});
	});
	servers.push(server);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests, refused };
}

export type LaneOptions = FakeMessagesApiOptions & {
	ttl?: "5m" | "1h";
	/** Claude Code announces an added tool at the end of the conversation only for some models. */
	modelId?: string;
};

export async function lane(provider: Record<string, unknown>, options: LaneOptions = {}) {
	const ttl = options.ttl ?? "1h";
	const api = await fakeMessagesApi(options);
	const root = mkdtempSync(join(tmpdir(), "senpi-8628-"));
	roots.push(root);
	const cwd = join(root, "work");
	mkdirSync(cwd);
	const claudeConfigDir = join(root, "claude-config");
	installAmbientLane({
		PATH: process.env.PATH ?? "",
		HOME: join(root, "home"),
		CLAUDE_CONFIG_DIR: claudeConfigDir,
		CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-fake-8628",
		CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
		CLAUDE_CODE_PROMPT_CACHE_TTL: ttl,
	});
	process.env.CLAUDE_CODE_EXECUTABLE = claudeCodeExecutable;
	trackClaudeCodeChildren();
	writeFileSync(
		join(process.env.SENPI_CODING_AGENT_DIR ?? "", "settings.json"),
		JSON.stringify({ claudeSdkOauthProvider: { tokenInjection: "ambient", ...provider } }),
	);
	const claudeModel: Model<Api> = { ...model, id: options.modelId ?? model.id, baseUrl: api.url };
	const send = (context: Context, sessionId: string, modelId = claudeModel.id) => {
		sessionIds.push(sessionId);
		return streamAnthropicSubscription({ ...claudeModel, id: modelId }, context, {
			cwd,
			sessionId,
			streamKind: "main",
			// A managed lane pins this lifetime itself; the ambient lane of this test pins it only when set.
			env: { CLAUDE_CODE_PROMPT_CACHE_TTL: ttl },
		}).result();
	};
	return { requests: api.requests, refused: api.refused, send, claudeModel, cwd, claudeConfigDir };
}

export function continuityDetails(result: AssistantMessage): Record<string, unknown>[] {
	return (result.diagnostics ?? [])
		.filter((diagnostic) => diagnostic.type === "claude_sdk_oauth_session_continuity")
		.map((diagnostic) => diagnostic.details as Record<string, unknown>);
}

export async function cleanupLanes(): Promise<void> {
	for (const id of sessionIds.splice(0)) {
		closeSession(id, "test_cleanup");
		forgetBinding(id);
	}
	await claudeCodeChildrenExited();
	resetScriptedSdk();
	await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}
