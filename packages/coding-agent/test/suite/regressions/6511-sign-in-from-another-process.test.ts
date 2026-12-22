import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
	createAgentSessionFromServices,
	createAgentSessionServices,
} from "../../../src/core/agent-session-services.ts";
import type { AgentSessionRuntime } from "../../../src/core/agent-session-runtime.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { createRpcConnectionHandler } from "../../../src/modes/rpc/connection-handler.ts";
import { makeSink } from "../rpc-connection-harness.ts";

/**
 * senpi#6511: Local Dori signs in through a separate process, so auth.json changes under a session that is already
 * open. The first command after the save must act on the file as it is now, whichever command that is, and a removed
 * sign-in must stop working the same way.
 */
const SAVE = [
	"const fs = require('node:fs');",
	"const [path, content] = process.argv.slice(1);",
	"fs.writeFileSync(path + '.other', content, { mode: 0o600 });",
	"fs.renameSync(path + '.other', path);",
].join("\n");

describe("an open session and a sign-in another process saved (senpi#6511)", () => {
	const cleanups: Array<() => Promise<void> | void> = [];
	afterEach(async () => {
		while (cleanups.length > 0) await cleanups.pop()?.();
	});

	async function open(options: { signedIn: boolean }) {
		const root = mkdtempSync(join(tmpdir(), "senpi-6511-"));
		cleanups.push(() => rmSync(root, { recursive: true, force: true }));
		const agentDir = join(root, "agent");
		mkdirSync(agentDir);
		const authPath = join(agentDir, "auth.json");
		const stored = (key: string) => JSON.stringify({ "late-sign-in": { type: "api_key", key } });
		writeFileSync(authPath, options.signedIn ? stored("first-key") : "{}");

		const keys: Array<string | undefined> = [];
		let hold: ((response: ServerResponse) => void) | undefined;
		const answer = (response: ServerResponse) => {
			response.writeHead(200, { "content-type": "text/event-stream" });
			const chunk = (delta: object, finish: string | null) =>
				`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: "late", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
			response.end(`${chunk({ role: "assistant", content: "answered" }, null)}${chunk({}, "stop")}data: [DONE]\n\n`);
		};
		const server = createServer((request, response) => {
			keys.push(request.headers.authorization);
			request.resume();
			if (hold) hold(response);
			else answer(response);
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		cleanups.push(() => new Promise((resolve) => server.close(() => resolve())));
		cleanups.push(() => server.closeAllConnections());
		writeFileSync(
			join(agentDir, "models.json"),
			JSON.stringify({
				providers: {
					"late-sign-in": {
						baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
						api: "openai-completions",
						models: [{ id: "late", input: ["text"], contextWindow: 500_000, maxTokens: 4096 }],
					},
				},
			}),
		);

		const services = await createAgentSessionServices({ cwd: root, agentDir });
		const { session } = await createAgentSessionFromServices({
			services,
			sessionManager: SessionManager.inMemory(root),
		});
		cleanups.push(() => session.dispose());
		const collected = makeSink();
		const host = { session, setRebindSession: () => {}, dispose: async () => {} } as unknown as AgentSessionRuntime;
		const handler = createRpcConnectionHandler(host, collected.sink);
		cleanups.push(() => handler.dispose());
		await handler.ready;

		let next = 0;
		const send = async (command: Record<string, unknown>) => {
			const id = `r-${next++}`;
			await handler.handleInputLine(JSON.stringify({ id, ...command }));
			return collected.waitFor((message) => message.id === id && message.type === "response", 10_000);
		};
		const settled = () => collected.messages().filter((message) => message.type === "agent_settled").length;
		return {
			keys,
			send,
			session,
			holdNext: () =>
				new Promise<() => void>((resolve) => {
					hold = (response) => {
						hold = undefined;
						resolve(() => answer(response));
					};
				}),
			save: (content: string) => promisify(execFile)(process.execPath, ["-e", SAVE, authPath, content]),
			stored,
			pick: () => send({ type: "set_model", scope: "session", provider: "late-sign-in", modelId: "late" }),
			prompt: async () => {
				const before = settled();
				const accepted = await send({ type: "prompt", message: "hello" });
				if (accepted.success) await collected.waitFor(() => settled() > before, 10_000);
				return accepted;
			},
			signedIn: async () => {
				const { data } = await send({ type: "get_auth_providers" });
				const { providers } = data as { providers: Array<{ id: string; status: { configured: boolean } }> };
				return providers.find((row) => row.id === "late-sign-in")?.status.configured;
			},
		};
	}

	it("switches to the new provider's model and sends its key on the next turn", async () => {
		const h = await open({ signedIn: false });
		await h.save(h.stored("late-key"));

		expect(await h.pick()).toMatchObject({ success: true, data: { provider: "late-sign-in", id: "late" } });
		expect(await h.prompt()).toMatchObject({ success: true });
		expect(h.keys).toEqual(["Bearer late-key"]);
	});

	it("switches while another connection reads the models at the same time", async () => {
		const h = await open({ signedIn: false });
		await h.save(h.stored("late-key"));

		const [picked, listed] = await Promise.all([h.pick(), h.send({ type: "get_available_models" })]);

		expect(picked).toMatchObject({ success: true });
		expect(listed.data).toMatchObject({ models: [{ provider: "late-sign-in", id: "late" }] });
	});

	it("lists the provider as signed in, and as signed out once another process removed it", async () => {
		const h = await open({ signedIn: false });
		expect(await h.signedIn()).toBe(false);
		await h.save(h.stored("late-key"));
		expect(await h.signedIn()).toBe(true);
		await h.save("{}");
		expect(await h.signedIn()).toBe(false);
	});

	it("refuses the model of a removed sign-in and sends no request with its key", async () => {
		const h = await open({ signedIn: true });
		expect(await h.pick()).toMatchObject({ success: true });
		await h.save("{}");

		expect(await h.prompt()).toMatchObject({ success: false, errorCode: "provider_credentials_missing" });
		expect(await h.pick()).toMatchObject({ success: false, errorCode: "model_not_found" });
		expect(h.keys).toEqual([]);
	});

	it("lets a running turn finish on the key it started with; the next turn uses the new one", async () => {
		const h = await open({ signedIn: true });
		expect(await h.pick()).toMatchObject({ success: true });
		const requested = h.holdNext();
		const running = h.prompt();
		const release = await requested;
		await h.save(h.stored("second-key"));
		expect(await h.signedIn()).toBe(true);
		release();
		await running;

		expect(h.session.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
		await h.prompt();
		expect(h.keys).toEqual(["Bearer first-key", "Bearer second-key"]);
	});
});
