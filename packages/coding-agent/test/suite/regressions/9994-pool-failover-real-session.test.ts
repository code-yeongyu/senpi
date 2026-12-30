// senpi#9994 with a real session, its built-in extensions, a real pool of stored logins and a server on localhost.
import { mkdtempSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { AgentSession } from "../../../src/core/agent-session.ts";
import { AuthStorage } from "../../../src/core/auth-storage.ts";
import { ModelRuntime } from "../../../src/core/model-runtime.ts";
import { createAgentSession } from "../../../src/core/sdk.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { type Settings, SettingsManager } from "../../../src/core/settings-manager.ts";

const partial = (login: string) => `half an answer of ${login}`;
let dir: string;
let server: Server;
let session: AgentSession | undefined;
let requests: string[];
/** The logins whose usage limit is reached after a part of the answer has arrived. */
let limited: ReadonlySet<string>;

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "senpi-9994-real-"));
	requests = [];
	server = createServer((request, response) => {
		request.resume().once("end", () => {
			const login = String(request.headers.authorization).replace("Bearer ", "");
			requests.push(login);
			const send = (data: object) => response.write(`data: ${JSON.stringify(data)}\n\n`);
			const text = limited.has(login) ? partial(login) : `served by ${login}`;
			response.writeHead(200, { "content-type": "text/event-stream" });
			send({
				id: "1",
				object: "chat.completion.chunk",
				choices: [{ index: 0, delta: { role: "assistant", content: text } }],
			});
			if (limited.has(login)) {
				const message = "The usage limit has been reached";
				send({ error: { message, type: "usage_limit_reached", code: "usage_limit_reached" } });
			} else {
				send({
					id: "1",
					object: "chat.completion.chunk",
					choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
				});
				response.write("data: [DONE]\n\n");
			}
			response.end();
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
});

afterEach(async () => {
	await session?.dispose();
	session = undefined;
	await new Promise((resolve) => server.close(resolve));
	await rm(dir, { recursive: true, force: true });
});

async function open(settings: Partial<Settings> = {}, mode: "print" | "rpc" = "print"): Promise<AgentSession> {
	const address = server.address();
	if (address === null || typeof address === "string") throw new Error("no port");
	const model = { id: "m1", contextWindow: 100_000, maxTokens: 1_000 };
	const provider = {
		baseUrl: `http://127.0.0.1:${address.port}/v1`,
		api: "openai-completions",
		credentials: {},
		models: [model],
	};
	const modelsPath = join(dir, "models.json");
	writeFileSync(modelsPath, JSON.stringify({ providers: { one: provider, two: provider } }));
	const credentials = AuthStorage.create(join(dir, "auth.json"));
	for (const id of ["one", "two"]) {
		const names = ["alpha", "beta"].map((name) => `${id}-${name}`);
		const accounts = names.map((name) => ({ name, key: name, source: "login" as const }));
		await credentials.modify(id, async () => ({ type: "api_key", key: `${id}-alpha`, accounts, order: names }));
	}
	const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, ...settings });
	const modelRuntime = await ModelRuntime.create({
		credentials,
		modelsPath,
		agentDir: dir,
		allowModelNetwork: false,
		settingsManager,
	});
	const created = await createAgentSession({
		modelRuntime,
		model: modelRuntime.getModel("one", "m1"),
		agentDir: dir,
		cwd: dir,
		settingsManager,
		sessionManager: SessionManager.create(dir, join(dir, "sessions")),
	});
	session = created.session;
	await session.bindExtensions({ mode });
	return session;
}

async function conversation(of: AgentSession) {
	const context = await of.sessionManager.buildSessionContext();
	const branch = await of.sessionManager.getBranch();
	return { text: JSON.stringify([context.messages, of.messages]), branch };
}

it("leaves the failed part out of the conversation, and keeps what extensions wrote after it", async () => {
	limited = new Set(["one-alpha"]);
	const real = await open();
	const written: string[] = [];
	real.subscribe((event) => {
		if (event.type === "entry_appended" && event.entry.type === "custom") written.push(event.entry.customType);
	});
	await real.prompt("hello");

	expect(requests).toEqual(["one-alpha", "one-beta"]);
	const { text, branch } = await conversation(real);
	expect(text).toContain("served by one-beta");
	expect(text).not.toContain(partial("one-alpha"));
	const kept = branch.filter((entry) => entry.type === "custom").map((entry) => entry.customType);
	expect(written.length).toBeGreaterThan(0);
	expect(kept).toEqual(expect.arrayContaining([...new Set(written)]));
});

it("counts the replays anew on the provider it falls back to", async () => {
	limited = new Set(["one-alpha", "one-beta", "two-alpha"]);
	const real = await open({ retry: { fallbackChains: { "one/m1": ["two/m1"] } } });
	await real.prompt("hello");

	expect(requests).toEqual(["one-alpha", "one-beta", "two-alpha", "two-beta"]);
	const { text } = await conversation(real);
	expect(text).toContain("served by two-beta");
	for (const replayed of ["one-alpha", "two-alpha"]) expect(text).not.toContain(partial(replayed));
});

it("keeps a title written after the failed answer, and tells clients when all of the state stands again", async () => {
	limited = new Set(["one-alpha"]);
	const real = await open({}, "rpc");
	const manager = real.sessionManager;
	let ended = false;
	real.subscribe((event) => {
		if (event.type === "agent_end" && !ended) {
			ended = true;
			manager.appendCustomEntry("first");
			manager.appendSessionInfo("A title");
			manager.appendCustomEntry("second");
		}
		// Only the retry tells of this entry: a listener that writes then comes after all of the state.
		if (event.type === "entry_appended" && event.entry.type === "custom" && event.entry.customType === "first")
			manager.appendCustomEntry("listener");
	});
	await real.prompt("hello");

	expect(requests).toEqual(["one-alpha", "one-beta"]);
	const { text, branch } = await conversation(real);
	expect(text).not.toContain(partial("one-alpha"));
	expect(manager.getSessionName()).toBe("A title");
	const written = branch.flatMap((entry) => (entry.type === "custom" ? [entry.customType] : []));
	expect(written.filter((type) => ["first", "second", "listener"].includes(type))).toEqual([
		"first",
		"second",
		"listener",
	]);
});
