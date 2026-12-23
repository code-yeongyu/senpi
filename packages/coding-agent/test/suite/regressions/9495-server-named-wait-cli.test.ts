import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { hostSpawnEnv } from "../../helpers/rpc-host-spawn-env.ts";

// senpi#9495: the real CLI waits as long as the server asks, on a 503 and on an error event in a 200 stream.
const CLI = resolve(import.meta.dirname, "../../../src/cli.ts");
/** Longer than the default first backoff (2 s), so a retry that ignores it arrives early. */
const WAIT_MS = 5000;

const cleanups: Array<() => void> = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

const event = (data: { type: string; [key: string]: unknown }): string =>
	`event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`;

function answer(response: ServerResponse): void {
	response.writeHead(200, { "content-type": "text/event-stream" });
	response.end(
		[
			event({
				type: "message_start",
				message: {
					id: "msg_1",
					type: "message",
					role: "assistant",
					model: "wait-1",
					content: [],
					stop_reason: null,
					stop_sequence: null,
					usage: { input_tokens: 1, output_tokens: 1 },
				},
			}),
			event({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
			event({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "recovered" } }),
			event({ type: "content_block_stop", index: 0 }),
			event({
				type: "message_delta",
				delta: { stop_reason: "end_turn", stop_sequence: null },
				usage: { output_tokens: 1 },
			}),
			event({ type: "message_stop" }),
		].join(""),
	);
}

/**
 * Runs one print-mode turn; the first request gets `refuse`, every later one a normal answer. With `stopAt` the turn is
 * ended as soon as stderr matches it.
 */
async function runTurn(refuse: (response: ServerResponse) => void, settings: object = {}, stopAt?: RegExp) {
	const arrivals: number[] = [];
	let refusedAt = 0;
	const server = createServer((request, response) => {
		request.resume();
		request.on("end", () => {
			arrivals.push(performance.now());
			if (arrivals.length > 1) return answer(response);
			refusedAt = performance.now();
			refuse(response);
		});
	});
	server.listen(0, "127.0.0.1");
	cleanups.push(() => {
		server.closeAllConnections();
		server.close();
	});
	await once(server, "listening");

	const home = mkdtempSync(join(tmpdir(), "senpi-9495-"));
	cleanups.push(() => rmSync(home, { recursive: true, force: true }));
	const { port } = server.address() as AddressInfo;
	const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	const model = { id: "wait-1", name: "wait-1", reasoning: false, input: ["text"], cost };
	writeFileSync(
		join(home, "models.json"),
		JSON.stringify({
			providers: {
				waiting: {
					baseUrl: `http://127.0.0.1:${port}`,
					apiKey: "test",
					api: "anthropic-messages",
					models: [{ ...model, contextWindow: 128000, maxTokens: 1000 }],
				},
			},
		}),
	);

	writeFileSync(join(home, "settings.json"), JSON.stringify(settings));

	const child = spawn(
		process.execPath,
		[CLI, "--print", "--no-session", "--provider", "waiting", "--model", "wait-1", "hi"],
		{
			cwd: home,
			env: { ...hostSpawnEnv(), HOME: home, SENPI_CODING_AGENT_DIR: home, OMO_CODING_AGENT_DIR: home },
			stdio: ["ignore", "pipe", "pipe"],
		},
	);
	cleanups.push(() => child.kill("SIGKILL"));
	let stdout = "";
	let stderr = "";
	child.stdout.on("data", (chunk) => (stdout += chunk));
	child.stderr.on("data", (chunk) => {
		stderr += chunk;
		if (stopAt?.test(stderr)) child.kill("SIGKILL");
	});
	const [code] = await once(child, "close");
	return { code, stdout, stderr, requests: arrivals.length, waitedMs: (arrivals[1] ?? refusedAt) - refusedAt };
}

describe("a server that names its wait (senpi#9495)", () => {
	const overloaded = (message: string) => ({ type: "error", error: { type: "overloaded_error", message } });
	const refuseInStream = (response: ServerResponse) => {
		response.writeHead(200, { "content-type": "text/event-stream" });
		response.end(event(overloaded(`No healthy upstream (retry-after-ms: ${WAIT_MS})`)));
	};

	it.each([
		[
			"a 503 with a retry-after-ms header",
			(response: ServerResponse) => {
				response.writeHead(503, { "content-type": "application/json", "retry-after-ms": String(WAIT_MS) });
				response.end(JSON.stringify(overloaded("No healthy upstream")));
			},
		],
		[
			"a 503 with a retry-after header",
			(response: ServerResponse) => {
				response.writeHead(503, { "content-type": "application/json", "retry-after": String(WAIT_MS / 1000) });
				response.end(JSON.stringify(overloaded("No healthy upstream")));
			},
		],
		["an overloaded error event in a 200 stream", refuseInStream],
	])("waits, sends again and succeeds after %s", async (_name, refuse) => {
		const turn = await runTurn(refuse);

		expect(turn, turn.stderr).toMatchObject({ code: 0, requests: 2 });
		expect(turn.stdout).toContain("recovered");
		// Timers may fire a few milliseconds early.
		expect(turn.waitedMs).toBeGreaterThanOrEqual(WAIT_MS - 50);
	});

	it("tells the user until when it waits", async () => {
		const startedAt = Date.now();
		const turn = await runTurn(
			(response) => {
				response.writeHead(503, { "content-type": "application/json", "retry-after": "600" });
				response.end(JSON.stringify(overloaded("No healthy upstream")));
			},
			{},
			/Waiting until \d\d:\d\d, then retrying/,
		);

		const clock = (at: number) => {
			const time = new Date(at);
			return [time.getHours(), time.getMinutes()].map((part) => String(part).padStart(2, "0")).join(":");
		};
		const possible: string[] = [];
		for (let at = startedAt + 600_000; at < Date.now() + 660_000; at += 60_000) possible.push(clock(at));
		expect(possible).toContain(/Waiting until (\d\d:\d\d)/.exec(turn.stderr)?.[1]);
		expect(turn.requests).toBe(1);
	});

	it("waits past maxRetryDelayMs when no fallback model is configured", async () => {
		const turn = await runTurn(
			(response) => {
				response.writeHead(503, { "content-type": "text/plain" });
				response.end(`No healthy upstream (retry-after-ms: ${WAIT_MS})`);
			},
			{ retry: { provider: { maxRetryDelayMs: 1000 } } },
		);

		expect(turn, turn.stderr).toMatchObject({ code: 0, requests: 2 });
		expect(turn.stdout).toContain("recovered");
		expect(turn.waitedMs).toBeGreaterThanOrEqual(WAIT_MS - 50);
	});
});
