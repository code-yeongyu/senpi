import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { getModels } from "@earendil-works/pi-ai/compat";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	CLAUDE_CODE_DEFAULT_CONTEXT_WINDOW,
	LEGACY_LONG_CONTEXT_MODEL_IDS,
} from "../../../src/core/extensions/builtin/anthropic-subscription/context-window.ts";

const PARALLEL_SESSIONS = 4;

let directory: string;
const server = createServer((request, response) => {
	let body = "";
	request.on("data", (chunk) => {
		body += chunk;
	});
	request.on("end", () => {
		if (!request.url?.includes("/v1/messages")) {
			response.writeHead(404).end();
			return;
		}
		const { model } = JSON.parse(body) as { model: string };
		const events = [
			{
				type: "message_start",
				message: {
					id: "msg_1",
					type: "message",
					role: "assistant",
					model,
					content: [],
					stop_reason: null,
					stop_sequence: null,
					usage: { input_tokens: 1, output_tokens: 1 },
				},
			},
			{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
			{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
			{ type: "content_block_stop", index: 0 },
			{
				type: "message_delta",
				delta: { stop_reason: "end_turn", stop_sequence: null },
				usage: { output_tokens: 1 },
			},
			{ type: "message_stop" },
		];
		response.writeHead(200, { "content-type": "text/event-stream" });
		response.end(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
	});
});

beforeAll(async () => {
	directory = await mkdtemp(join(tmpdir(), "senpi-3801-window-"));
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
});

afterAll(async () => {
	await new Promise<void>((resolve) => server.close(() => resolve()));
	await rm(directory, { recursive: true, force: true });
});

/** The context window the bundled Claude Code gives a model id, read from the result of one local turn. */
async function bundledContextWindow(model: string): Promise<number | undefined> {
	const { port } = server.address() as AddressInfo;
	const turn = query({
		prompt: "hi",
		options: {
			model,
			cwd: directory,
			maxTurns: 1,
			settingSources: [],
			env: {
				PATH: process.env.PATH ?? "",
				TMPDIR: directory,
				HOME: join(directory, "home"),
				CLAUDE_CONFIG_DIR: join(directory, "claude-config", model),
				ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`,
				CLAUDE_CODE_OAUTH_TOKEN: "fake-oauth-token-for-local-mock-server",
				CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
			},
		},
	});
	for await (const message of turn) {
		if (message.type === "result") return message.modelUsage[model]?.contextWindow;
	}
	return undefined;
}

describe("#3801: the legacy long-context ids follow the bundled Claude Code catalog", () => {
	it("gives 200k by plain id to exactly the legacy ids among the models senpi lists above 200k", async () => {
		const longContextIds = getModels("anthropic")
			.filter((model) => model.contextWindow > CLAUDE_CODE_DEFAULT_CONTEXT_WINDOW)
			.map((model) => model.id);
		const ids = [...new Set([...LEGACY_LONG_CONTEXT_MODEL_IDS, ...longContextIds])];
		const windows = new Map<string, number | undefined>();
		const pending = [...ids];
		await Promise.all(
			Array.from({ length: PARALLEL_SESSIONS }, async () => {
				for (let id = pending.shift(); id !== undefined; id = pending.shift()) {
					windows.set(id, await bundledContextWindow(id));
				}
			}),
		);

		expect(Object.fromEntries(windows)).toEqual(
			Object.fromEntries(
				ids.map((id) => [
					id,
					LEGACY_LONG_CONTEXT_MODEL_IDS.has(id) ? CLAUDE_CODE_DEFAULT_CONTEXT_WINDOW : 1_000_000,
				]),
			),
		);
	});
});
