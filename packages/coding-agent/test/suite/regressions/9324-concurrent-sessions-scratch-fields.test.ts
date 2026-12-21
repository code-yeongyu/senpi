/**
 * senpi#9324: two sessions on one in-process multi-session RPC host, each with a tool call held mid-stream
 * (fused-equivalence E30's shape). The openai-completions provider kept its parse buffers (`partialArgs`,
 * `streamIndex`) on the live tool-call block every streamed event references, so whether a record carried them
 * depended on when the host serialized it relative to the provider's cleanup. Records go through the real socket
 * dispatch `runSocketHost` builds (`socketSink`, `attachJsonlLineReader`, `writer.withConnection` ->
 * `createHostCore(...).handle`) on the CLI runtime a `--listen` host uses; only the model is a loopback server.
 *
 * Each stream holds after its argument deltas until the test has read a `toolcall_delta` record for it, so the
 * delta records are serialized while the provider is mid-call - no timing decides what the wire carries.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { connect, createServer, type Server, type Socket } from "node:net";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseArgs } from "../../../src/cli/args.ts";
import { createCliRuntimeFactory } from "../../../src/main.ts";
import { attachJsonlLineReader } from "../../../src/modes/rpc/jsonl.ts";
import { createHostCore } from "../../../src/modes/rpc/multi-session-host.ts";
import { SessionEventWriter } from "../../../src/modes/rpc/session-event-writer.ts";
import { socketSink } from "../../../src/modes/rpc/socket-sink.ts";

type WireRecord = Record<string, unknown>;

const LEAN_ARGS = ["--mode", "rpc", "--multi-session", "--no-extensions", "--no-skills", "--no-context-files"];
const PROVIDER = "issue9324-loopback";
const MODEL = "loopback-completions";
/** Inside the suite's 30 s testTimeout, so a record that never arrives fails by name, not as a test timeout. */
const DEADLINE_MS = 25_000;
const SCRATCH_KEYS = new Set(["partialArgs", "streamIndex", "customInput"]);

interface HeldStream {
	readonly arrived: PromiseWithResolvers<void>;
	readonly release: PromiseWithResolvers<void>;
}

/** An OpenAI-compatible `/chat/completions`: a first turn streams one `read` call and holds before finishing it. */
async function startHoldingModel(labels: readonly string[]) {
	const held = new Map<string, HeldStream>(
		labels.map((label) => [label, { arrived: Promise.withResolvers(), release: Promise.withResolvers() }]),
	);
	const base = { id: "chatcmpl-9324", object: "chat.completion.chunk", created: 0, model: MODEL };
	const chunk = (choice: object, extra: object = {}) =>
		`data: ${JSON.stringify({ ...base, ...extra, choices: [{ index: 0, ...choice }] })}\n\n`;
	const usage = { usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } };
	const server: HttpServer = createHttpServer((request, response) => {
		let body = "";
		request.on("data", (data: Buffer) => {
			body += data.toString();
		});
		request.on("end", async () => {
			response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
			const messages = (JSON.parse(body) as { messages: Array<{ role: string; content: unknown }> }).messages;
			if (messages.some((message) => message.role === "tool")) {
				response.write(chunk({ delta: { role: "assistant", content: "done" }, finish_reason: null }));
				response.write(chunk({ delta: {}, finish_reason: "stop" }, usage));
				response.end("data: [DONE]\n\n");
				return;
			}
			const label = labels.find((candidate) => JSON.stringify(messages.at(-1)?.content).includes(candidate));
			const stream = label === undefined ? undefined : held.get(label);
			if (label === undefined || stream === undefined)
				throw new Error(`unexpected first turn: ${body.slice(0, 200)}`);
			const call = (args: string, head: object = {}) =>
				chunk({
					delta: { tool_calls: [{ index: 0, ...head, function: { arguments: args } }] },
					finish_reason: null,
				});
			response.write(
				call('{"path":', { id: `call_${label}`, type: "function", function: { name: "read", arguments: "" } }),
			);
			response.write(call(`"${label}.txt"}`));
			stream.arrived.resolve();
			await stream.release.promise;
			response.write(chunk({ delta: {}, finish_reason: "tool_calls" }, usage));
			response.end("data: [DONE]\n\n");
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	return {
		baseUrl: `http://127.0.0.1:${port}/v1`,
		held: (label: string) => held.get(label) as HeldStream,
		close: () => new Promise<void>((resolve) => server.close(() => resolve())),
	};
}

/** One socket connection to the host: every record it receives, and a bounded wait for the next match. */
function connection(socket: Socket) {
	const records: WireRecord[] = [];
	const waiters: Array<{ match: (record: WireRecord) => boolean; resolve: (record: WireRecord) => void }> = [];
	attachJsonlLineReader(socket, (line) => {
		const record = JSON.parse(line) as WireRecord;
		records.push(record);
		for (const waiter of [...waiters]) {
			if (!waiter.match(record)) continue;
			waiters.splice(waiters.indexOf(waiter), 1);
			waiter.resolve(record);
		}
	});
	let serial = 0;
	const next = (match: (record: WireRecord) => boolean, what: string): Promise<WireRecord> => {
		const seen = records.find(match);
		if (seen) return Promise.resolve(seen);
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error(`no ${what} within ${DEADLINE_MS} ms`)), DEADLINE_MS);
			waiters.push({
				match,
				resolve: (record) => {
					clearTimeout(timer);
					resolve(record);
				},
			});
		});
	};
	return {
		records,
		next,
		async send(command: WireRecord): Promise<WireRecord> {
			const id = `c-${++serial}`;
			const answer = next((record) => record.type === "response" && record.id === id, `answer to ${id}`);
			socket.write(`${JSON.stringify({ ...command, id })}\n`);
			return answer;
		},
	};
}

/** Every path under `value` whose key is a provider parse buffer. */
function scratchPaths(value: unknown, path = "$"): string[] {
	if (value === null || typeof value !== "object") return [];
	return Object.entries(value).flatMap(([key, child]) => [
		...(SCRATCH_KEYS.has(key) ? [`${path}.${key}`] : []),
		...scratchPaths(child, `${path}.${key}`),
	]);
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.unstubAllEnvs();
});

describe("senpi#9324: concurrent sessions on one in-process RPC host", () => {
	it("never put a provider parse buffer on the wire while two sessions stream interleaved tool calls", async () => {
		const scratch = mkdtempSync(join(tmpdir(), "senpi-9324-"));
		cleanups.push(() => rmSync(scratch, { recursive: true, force: true }));
		const cwd = join(scratch, "cwd");
		const agentDir = join(scratch, "agent");
		for (const dir of [cwd, agentDir]) mkdirSync(dir);
		for (const label of ["alpha", "bravo"]) writeFileSync(join(cwd, `${label}.txt`), `${label}\n`);
		for (const name of ["SENPI_CODING_AGENT_DIR", "OMO_CODING_AGENT_DIR"]) vi.stubEnv(name, agentDir);
		for (const name of ["OMO_RPC_SOCKET_PATH", "OMO_RPC_SOCKET", "SENPI_RPC_SOCKET", "PI_RPC_SOCKET"])
			vi.stubEnv(name, undefined);

		const model = await startHoldingModel(["alpha", "bravo"]);
		cleanups.push(() => model.close());
		const writer = new SessionEventWriter(() => {});
		const core = createHostCore(
			{
				agentDir,
				cwd,
				permissionPreset: "full-access",
				createRuntime: createCliRuntimeFactory(
					{ parsed: parseArgs(LEAN_ARGS), cwd, agentDir, appMode: "rpc" },
					{
						extensionFactories: [
							(pi) =>
								pi.registerProvider(PROVIDER, {
									baseUrl: model.baseUrl,
									apiKey: "loopback",
									api: "openai-completions",
									models: [
										{
											id: MODEL,
											name: MODEL,
											reasoning: false,
											input: ["text"],
											cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
											contextWindow: 128_000,
											maxTokens: 4096,
										},
									],
								}),
						],
					},
				),
				creationModel: { provider: PROVIDER, modelId: MODEL },
			},
			writer,
			[],
		);
		cleanups.push(() => core.router.dispose());
		let connections = 0;
		const server: Server = createServer((socket) => {
			const id = `socket-${++connections}`;
			writer.registerConnection(id, socketSink(socket));
			socket.once("close", () => writer.unregisterConnection(id));
			socket.once("error", () => writer.unregisterConnection(id));
			attachJsonlLineReader(socket, (line) => void writer.withConnection(id, () => core.handle(line)));
		});
		const socketPath = join(scratch, "host.sock");
		await new Promise<void>((resolve) => server.listen(socketPath, resolve));
		cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
		const attach = async () => {
			const socket = connect(socketPath);
			cleanups.push(() => void socket.destroy());
			await new Promise<void>((resolve) => socket.once("connect", resolve));
			const client = connection(socket);
			const opened = await client.send({ type: "open_session", cwd });
			expect(opened).toMatchObject({ success: true });
			return { client, sessionId: (opened.data as { sessionId: string }).sessionId };
		};
		const a = await attach();
		const b = await attach();
		const delta = (session: { sessionId: string }) => (record: WireRecord) =>
			record.type === "message_update" &&
			record.sessionId === session.sessionId &&
			(record.assistantMessageEvent as { type?: string } | undefined)?.type === "toolcall_delta";
		const ended = (session: { sessionId: string }) => (record: WireRecord) =>
			record.type === "agent_end" && record.sessionId === session.sessionId;

		// A's call is mid-stream; B prompts while it is held; B finishes first, then A (E30's order).
		void a.client.send({ type: "prompt", sessionId: a.sessionId, message: "read alpha" });
		await model.held("alpha").arrived.promise;
		await a.client.next(delta(a), "A toolcall_delta");
		void b.client.send({ type: "prompt", sessionId: b.sessionId, message: "read bravo" });
		await model.held("bravo").arrived.promise;
		await b.client.next(delta(b), "B toolcall_delta");
		model.held("bravo").release.resolve();
		await b.client.next(ended(b), "B agent_end");
		model.held("alpha").release.resolve();
		await a.client.next(ended(a), "A agent_end");

		for (const { client, sessionId } of [a, b]) {
			const streamed = client.records.filter((record) => record.sessionId === sessionId);
			expect(streamed.some((record) => delta({ sessionId })(record))).toBe(true);
			expect(streamed.flatMap((record, index) => scratchPaths(record, `$[${index}]`))).toEqual([]);
		}
	});
});
