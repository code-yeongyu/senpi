import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { observeInProcessOpens } from "../rpc-in-process-entry-support.ts";
import { dataOf, statusHost } from "../rpc-session-status-support.ts";
import { EVENT_SAFETY_MS } from "./4272-worker-acceptance-support.ts";

// What claude-sonnet-5-5 streamed on 2026-12-27 for "think, then call the read tool"; ids and signature are replaced.
const RECORDED = readFileSync(join(import.meta.dirname, "../../fixtures/claude-thinking-then-tool.sse"), "utf8");
const DONE = [
	{
		type: "message_start",
		message: {
			id: "msg_2",
			type: "message",
			role: "assistant",
			model: "claude-sonnet-5-5",
			content: [],
			stop_reason: null,
			usage: { input_tokens: 1, output_tokens: 1 },
		},
	},
	{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
	{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "done" } },
	{ type: "content_block_stop", index: 0 },
	{ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } },
	{ type: "message_stop" },
]
	.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
	.join("");

afterEach(() => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});

// senpi#9853: the records of a real turn reach the compact state with the session's id on them. A hand-made record had
// none, so its test passed while the first real turn that thought and then called a tool still ended the state.
it("keeps the compact state through a recorded Claude turn that thinks and then calls a tool", async () => {
	vi.stubEnv("SENPI_ENGINE_SOCKET_COMPACT_UPDATES", "1");
	const replies = [RECORDED, DONE];
	const server = createServer((request, response) => {
		request.resume();
		response.writeHead(200, { "content-type": "text/event-stream" });
		response.end(replies.shift() ?? DONE);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const stderr = vi.spyOn(process.stderr, "write");
	try {
		const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
		await using host = await statusHost({
			extension: (pi) =>
				pi.registerProvider("recorded", {
					baseUrl,
					apiKey: "synthetic",
					api: "anthropic-messages",
					models: [
						{
							id: "claude-sonnet-5-5",
							name: "Recorded Claude",
							reasoning: true,
							input: ["text"],
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
							contextWindow: 200_000,
							maxTokens: 8_000,
						},
					],
				}),
		});
		const admissions = observeInProcessOpens(host);
		const client = host.client("lane");
		const sessionId = String(dataOf(await client.request({ type: "open_session", cwd: host.cwd })).sessionId);
		const lane = admissions.entryFor(sessionId)?.acceptance;
		if (!lane) throw new Error("no real lane");
		dataOf(
			await client.request({ type: "set_model", sessionId, provider: "recorded", modelId: "claude-sonnet-5-5" }),
		);
		const idle = client.waitFor((record) => record.type === "agent_idle", EVENT_SAFETY_MS);
		dataOf(await client.request({ type: "prompt", sessionId, message: "think, then read note.txt" }));
		await idle;
		await host.writer.flush();
		await lane.idle();

		expect(replies).toEqual([]);
		expect(stderr.mock.calls.map(([text]) => String(text)).filter((text) => text.includes("unavailable"))).toEqual(
			[],
		);
		const root = lane.freeze();
		try {
			const { messages } = await lane.readCurrent(root);
			const turn = messages.find(({ message }) => JSON.stringify(message?.content ?? "").includes("toolCall"));
			expect(turn?.message?.content).toMatchObject([
				{ type: "thinking", startedAt: expect.any(Number), endedAt: expect.any(Number) },
				{ type: "toolCall", name: "read", arguments: { path: "note.txt" } },
			]);
			expect(JSON.stringify(turn?.message?.content)).not.toContain(sessionId);
		} finally {
			lane.release(root);
		}
	} finally {
		server.close();
	}
}, 600_000);
