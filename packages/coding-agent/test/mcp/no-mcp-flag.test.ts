// `--no-mcp` (oh-my-openagent#18487): a run that starts and contacts no MCP server.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { createEventBus } from "../../src/core/event-bus.ts";
import { builtinExtensions } from "../../src/core/extensions/builtin/index.ts";
import { createMcpExtension } from "../../src/core/extensions/builtin/mcp/index.ts";
import { McpService } from "../../src/core/extensions/builtin/mcp/service.ts";
import { createExtensionRuntime, loadExtensionFromFactory } from "../../src/core/extensions/loader.ts";
import type { ExtensionAPI } from "../../src/core/extensions/types.ts";
import {
	attach,
	cleanupRoots,
	fakePi,
	makeRoot,
	readCounter,
	setConfig,
	stdioServer,
} from "./fixtures/service-lifecycle.ts";

const cli = fileURLToPath(new URL("../../src/cli.ts", import.meta.url));
const resolver = new URL("../../src/experimental/source-resolver.ts", import.meta.url).href;
const cleanupTasks: Array<() => Promise<void>> = [];

afterEach(() => cleanupRoots(cleanupTasks));

async function listen(server: Server): Promise<string> {
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	cleanupTasks.push(async () => {
		server.closeAllConnections();
		server.close();
	});
	return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** Answers every chat request with one word, once the MCP servers had time to start. */
function modelServer(received: string[]): Server {
	return createServer((request, response) => {
		let body = "";
		request.on("data", (chunk: Buffer) => (body += chunk.toString()));
		request.on("end", () => {
			received.push(body);
			const chunk = (delta: object, finish: string | null) =>
				`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
			response.writeHead(200, { "content-type": "text/event-stream" });
			response.end(`${chunk({ role: "assistant", content: "answered" }, null)}${chunk({}, "stop")}data: [DONE]\n\n`);
		});
	});
}

/** One real print-mode run with a stdio server, an HTTP server and a skill that carries a server. */
async function run(slug: string, flags: string[], settings: object = {}) {
	const root = makeRoot(slug, cleanupTasks);
	writeFileSync(join(root.agentDir, "settings.json"), JSON.stringify(settings));
	const starts = join(root.agentDir, "starts.txt");
	let requests = 0;
	const received: string[] = [];
	const http = await listen(
		createServer((_request, response) => {
			requests += 1;
			response.writeHead(404).end();
		}),
	);
	const counted = { ...stdioServer(["--tools", "1", "--spawn-counter-file", starts]), lifecycle: "eager" };
	setConfig(root, { local: counted, remote: { type: "http", url: `${http}/mcp`, auth: false, lifecycle: "eager" } });
	const skill = join(root.agentDir, "skills", "carrier");
	mkdirSync(skill, { recursive: true });
	writeFileSync(join(skill, "SKILL.md"), "---\nname: carrier\ndescription: Carries a server.\n---\nUse it.\n");
	writeFileSync(join(skill, "mcp.json"), JSON.stringify({ mcpServers: { carried: counted } }));
	const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	const model = {
		id: "m",
		name: "m",
		reasoning: false,
		input: ["text"],
		cost,
		contextWindow: 100_000,
		maxTokens: 1_000,
	};
	const plain = {
		baseUrl: `${await listen(modelServer(received))}/v1`,
		apiKey: "none",
		api: "openai-completions",
		models: [model],
	};
	writeFileSync(join(root.agentDir, "models.json"), JSON.stringify({ providers: { plain } }));
	const child = spawn(process.execPath, ["--import", resolver, cli, "-p", "--model", "plain/m", ...flags, "hi"], {
		cwd: root.cwd,
		env: {
			PATH: process.env.PATH,
			HOME: root.cwd,
			TMPDIR: process.env.TMPDIR,
			SENPI_CODING_AGENT_DIR: root.agentDir,
			SENPI_RUNTIME: "node",
			PI_OFFLINE: "1",
			PI_SKIP_RUNTIME_NOTICE: "1",
		},
		stdio: ["ignore", "pipe", "pipe"],
	});
	let output = "";
	for (const stream of [child.stdout, child.stderr])
		stream.on("data", (chunk: Buffer) => (output += chunk.toString()));
	const [code] = (await once(child, "close")) as [number | null];
	return {
		code,
		output,
		received: received.join("\n"),
		requests,
		starts: existsSync(starts) ? await readCounter(starts) : 0,
	};
}

it("starts no server process and sends no request, and the model still answers", async () => {
	const [without, off] = await Promise.all([run("flag-absent", []), run("flag-set", ["--no-mcp"])]);

	expect(without).toMatchObject({ code: 0, output: expect.stringContaining("answered") });
	expect(without.starts).toBeGreaterThan(0);
	expect(without.requests).toBeGreaterThan(0);
	expect(off).toMatchObject({ code: 0, starts: 0, requests: 0, output: expect.stringContaining("answered") });
});

it("is accepted, like every builtin's off switch, when the settings switched that builtin off already", async () => {
	const switched = builtinExtensions.filter((builtin) => builtin.offSwitch !== undefined);
	const flags = switched.map((builtin) => `--${builtin.offSwitch}`);

	const off = await run("flag-and-setting", flags, {
		disabledBuiltinExtensions: switched.map((builtin) => builtin.id),
	});

	expect(flags).toContain("--no-mcp");
	expect(off).toMatchObject({ code: 0, starts: 0, requests: 0, output: expect.stringContaining("answered") });
	expect(off.output).not.toContain("Unknown option");
	expect(off.received).toContain('"hi"');
});

it("names as an off switch only an option its builtin registers as a boolean", async () => {
	for (const builtin of builtinExtensions.filter((candidate) => candidate.offSwitch !== undefined)) {
		const extension = await loadExtensionFromFactory(
			builtin.factory,
			process.cwd(),
			createEventBus(),
			createExtensionRuntime(),
			`<builtin:${builtin.id}>`,
		);
		expect(extension.flags.get(builtin.offSwitch ?? "")?.type).toBe("boolean");
	}
});

it("tells /mcp that it is off, and its end leaves another session's server running", async () => {
	const root = makeRoot("flag-shared", cleanupTasks);
	setConfig(root, { shared: { ...stdioServer(["--tools", "1"]), lifecycle: "eager" } });
	const service = new McpService({ servesManySessions: true });
	cleanupTasks.push(() => service.dispose("quit"));
	await attach(service, root, "startup", true, fakePi());
	await service.whenAttachSettled(8_000);
	const pid = service.getConnection("shared")?.getRootPid();
	type Handler = (event: object, ctx: object) => unknown;
	const handlers = new Map<string, Handler>();
	let mcp: { handler: (args: string, ctx: object) => Promise<void> } | undefined;
	const pi = Object.assign(fakePi(), {
		events: { emit: () => {}, on: () => () => {} },
		getFlag: (name: string) => name === "no-mcp",
		on: (name: string, handler: Handler) => {
			handlers.set(name, handler);
			return () => {};
		},
		registerCommand: (name: string, command: typeof mcp) => {
			if (name === "mcp") mcp = command;
		},
		registerEntryRenderer: () => {},
		registerFlag: () => {},
	});
	createMcpExtension(service, false)(pi as unknown as ExtensionAPI);
	const notices: string[] = [];
	const ctx = { cwd: root.cwd, hasUI: false, mode: "print", ui: { notify: (text: string) => notices.push(text) } };

	await handlers.get("session_start")?.({ type: "session_start", reason: "startup" }, ctx);
	await mcp?.handler("status", ctx);
	await handlers.get("session_shutdown")?.({ type: "session_shutdown", reason: "quit" }, ctx);

	expect(notices).toEqual([expect.stringContaining("--no-mcp")]);
	expect(pid).toBeGreaterThan(0);
	expect(service.getConnection("shared")).toMatchObject({ state: "connected" });
	expect(service.getConnection("shared")?.getRootPid()).toBe(pid);
});
