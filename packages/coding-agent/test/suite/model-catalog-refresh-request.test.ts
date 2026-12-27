import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { afterEach, describe, expect, test } from "vitest";

const cliEntry = join(import.meta.dirname, "..", "..", "src", "cli.ts");
const REMOTE_MODELS: Record<string, string> = {
	anthropic: "anthropic-remote-test-model",
	openai: "openai-remote-test-model",
};

interface CatalogServer {
	readonly origin: string;
	readonly counts: Record<string, number>;
	holdResponses(): void;
	releaseResponses(): void;
	failRequests(status: number): void;
	succeedRequests(): void;
	close(): Promise<void>;
}

async function startCatalogServer(): Promise<CatalogServer> {
	const counts: Record<string, number> = {};
	let gate: Promise<void> | undefined;
	let openGate: (() => void) | undefined;
	let failureStatus: number | undefined;
	const server: Server = createServer((request, response) => {
		const match = /^\/api\/models\/providers\/([^/?#]+)/u.exec(request.url ?? "");
		const providerId = match?.[1] === undefined ? "unknown" : decodeURIComponent(match[1]);
		counts[providerId] = (counts[providerId] ?? 0) + 1;
		const held = gate;
		void (async () => {
			if (held) await held;
			if (failureStatus !== undefined) {
				response.writeHead(failureStatus, { "content-type": "text/plain" });
				response.end("catalog failure");
				return;
			}
			const modelId = REMOTE_MODELS[providerId] ?? `${providerId}-remote-test-model`;
			const api = providerId === "openai" ? "openai-completions" : "anthropic-messages";
			const baseUrl = providerId === "openai" ? "https://api.openai.com/v1" : "https://api.anthropic.com";
			response.writeHead(200, {
				"content-type": "application/json",
				etag: `"test-${providerId}"`,
				"last-modified": new Date(Date.now() + 86_400_000).toUTCString(),
			});
			response.end(
				JSON.stringify([
					{
						id: modelId,
						name: "Remote test model",
						api,
						provider: providerId,
						baseUrl,
						reasoning: false,
						input: ["text"],
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						contextWindow: 128000,
						maxTokens: 4096,
					},
				]),
			);
		})();
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (address === null || typeof address === "string") throw new Error("catalog server has no TCP address");
	return {
		origin: `http://127.0.0.1:${address.port}`,
		counts,
		holdResponses() {
			if (gate === undefined) {
				gate = new Promise<void>((resolve) => {
					openGate = resolve;
				});
			}
		},
		releaseResponses() {
			openGate?.();
			openGate = undefined;
			gate = undefined;
		},
		failRequests(status: number) {
			failureStatus = status;
		},
		succeedRequests() {
			failureStatus = undefined;
		},
		close: () =>
			new Promise<void>((resolve) => {
				server.closeAllConnections();
				server.close(() => resolve());
			}),
	};
}

interface RpcLine {
	readonly type?: string;
	readonly id?: string;
	readonly command?: string;
	readonly success?: boolean;
	readonly data?: unknown;
	readonly [key: string]: unknown;
}

class HostProcess {
	readonly child: ChildProcessWithoutNullStreams;
	readonly lines: RpcLine[] = [];
	stderr = "";

	constructor(child: ChildProcessWithoutNullStreams) {
		this.child = child;
		child.stderr.setEncoding("utf8");
		child.stderr.on("data", (chunk: string) => {
			this.stderr += chunk;
		});
		const reader = createInterface({ input: child.stdout });
		reader.on("line", (line) => {
			if (line.trim() === "") return;
			try {
				this.lines.push(JSON.parse(line) as RpcLine);
			} catch {
				this.lines.push({ type: "unparsed", raw: line });
			}
		});
	}

	send(command: Record<string, unknown>): void {
		this.child.stdin.write(`${JSON.stringify(command)}\n`);
	}

	async stop(): Promise<void> {
		if (this.child.exitCode !== null || this.child.signalCode !== null) return;
		const exited = once(this.child, "exit");
		this.child.kill("SIGTERM");
		await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 2_000))]);
		if (this.child.exitCode === null && this.child.signalCode === null) {
			this.child.kill("SIGKILL");
			await once(this.child, "exit");
		}
	}
}

async function waitForLine(
	host: HostProcess,
	predicate: (line: RpcLine) => boolean,
	timeoutMs = 20_000,
): Promise<RpcLine> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const found = host.lines.find(predicate);
		if (found !== undefined) return found;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	throw new Error(
		`Timed out waiting for an RPC line. Lines: ${JSON.stringify(host.lines).slice(0, 1500)} Stderr: ${host.stderr.slice(-1000)}`,
	);
}

async function waitWithoutCatalogRequests(
	server: CatalogServer,
	expected: Record<string, number>,
	windowMs = 200,
): Promise<void> {
	const deadline = Date.now() + windowMs;
	while (Date.now() < deadline) {
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(server.counts).toEqual(expected);
	}
}

async function waitForCounts(server: CatalogServer, expected: number, timeoutMs = 10_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (Object.keys(REMOTE_MODELS).every((providerId) => (server.counts[providerId] ?? 0) >= expected)) return;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	throw new Error(`Timed out waiting for catalog requests. Counts: ${JSON.stringify(server.counts)}`);
}

const roots: string[] = [];
const servers: CatalogServer[] = [];
const hosts: HostProcess[] = [];

afterEach(async () => {
	for (const host of hosts.splice(0)) await host.stop();
	for (const server of servers.splice(0)) await server.close();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function makeRoot(agentDir?: string): { root: string; agentDir: string; preload: string } {
	const root = mkdtempSync(join(tmpdir(), "senpi-model-catalog-"));
	roots.push(root);
	const resolvedAgentDir = agentDir ?? join(root, "agent");
	mkdirSync(resolvedAgentDir, { recursive: true, mode: 0o700 });
	const preload = join(root, "catalog-fetch-redirect.cjs");
	writeFileSync(
		preload,
		[
			"const origin = process.env.SENPI_TEST_CATALOG_ORIGIN;",
			"if (origin) {",
			"  const original = globalThis.fetch;",
			"  globalThis.fetch = function (input, init) {",
			"    try {",
			"      const url = typeof input === 'string' ? new URL(input) : input instanceof URL ? new URL(input.href) : new URL(input.url);",
			"      if (url.hostname === 'pi.dev') {",
			"        const target = new URL(origin);",
			"        url.protocol = target.protocol;",
			"        url.host = target.host;",
			"        return original.call(globalThis, url, init);",
			"      }",
			"    } catch {}",
			"    return original.call(globalThis, input, init);",
			"  };",
			"}",
		].join("\n"),
		{ mode: 0o600 },
	);
	return { root, agentDir: resolvedAgentDir, preload };
}

function childEnvironment(
	root: string,
	agentDir: string,
	server: CatalogServer,
	preload: string,
	extra: Record<string, string>,
): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (/^(SENPI|OMO|PI)_/u.test(key)) continue;
		if (
			/^(ANTHROPIC|OPENAI|GEMINI|GOOGLE|AZURE|DEEPSEEK|GROQ|CEREBRAS|XAI|MISTRAL|OPENROUTER|AI_GATEWAY|ZAI|MINIMAX|MOONSHOT|KIMI|OPENCODE|CLOUDFLARE|HF)_/u.test(
				key,
			)
		)
			continue;
		if (key === "NODE_OPTIONS") continue;
		env[key] = value;
	}
	return {
		...env,
		PATH: process.env.PATH ?? "",
		HOME: root,
		TMPDIR: tmpdir(),
		SENPI_CODING_AGENT_DIR: agentDir,
		SENPI_RUNTIME: "node",
		PI_TELEMETRY: "0",
		PI_SKIP_VERSION_CHECK: "1",
		ANTHROPIC_API_KEY: "test-key",
		OPENAI_API_KEY: "test-key",
		NODE_OPTIONS: `--require=${preload}`,
		SENPI_TEST_CATALOG_ORIGIN: server.origin,
		...extra,
	};
}

async function startHost(
	server: CatalogServer,
	options: {
		root?: string;
		agentDir?: string;
		extraEnv?: Record<string, string>;
		args?: readonly string[];
		preload?: string;
	} = {},
): Promise<{ host: HostProcess; sessionId: string }> {
	const temp =
		options.root === undefined
			? makeRoot(options.agentDir)
			: {
					root: options.root,
					agentDir: options.agentDir ?? join(options.root, "agent"),
					preload: options.preload ?? join(options.root, "catalog-fetch-redirect.cjs"),
				};
	const rootForHost = options.root === undefined ? temp.root : options.root;
	const child = spawn(process.execPath, [cliEntry, "--mode", "rpc", "--multi-session", ...(options.args ?? [])], {
		cwd: rootForHost,
		env: childEnvironment(rootForHost, temp.agentDir, server, temp.preload, options.extraEnv ?? {}),
		stdio: ["pipe", "pipe", "pipe"],
	});
	const host = new HostProcess(child);
	hosts.push(host);
	host.send({ id: "open", type: "open_session", cwd: rootForHost });
	const opened = await waitForLine(host, (line) => line.type === "response" && line.id === "open");
	expect(opened.success, JSON.stringify(opened) + " stderr=" + host.stderr).toBe(true);
	const sessionId = (opened.data as { sessionId?: string } | undefined)?.sessionId;
	if (sessionId === undefined) throw new Error(`open_session returned no sessionId: ${JSON.stringify(opened)}`);
	return { host, sessionId };
}

async function waitForStoredCatalog(
	agentDir: string,
	predicate: (entries: Record<string, { models?: Array<{ id?: string }>; failedAt?: number }>) => boolean,
	timeoutMs = 20_000,
): Promise<void> {
	const path = join(agentDir, "models-store.json");
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		try {
			const parsed = JSON.parse(readFileSync(path, "utf8")) as Record<
				string,
				{ models?: Array<{ id?: string }>; failedAt?: number }
			>;
			if (predicate(parsed)) return;
		} catch {
			// The store may not exist yet or may be mid-rename.
		}
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	throw new Error(`Timed out waiting for saved catalog at ${path}`);
}

function savedCatalogModel(providerId: string, id: string): Record<string, unknown> {
	return {
		id,
		name: "Saved model",
		api: providerId === "openai" ? "openai-completions" : "anthropic-messages",
		provider: providerId,
		baseUrl: providerId === "openai" ? "https://api.openai.com/v1" : "https://api.anthropic.com",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128000,
		maxTokens: 4096,
	};
}

function modelIds(response: RpcLine): string[] {
	const models = (response.data as { models?: Array<{ id?: string }> } | undefined)?.models ?? [];
	return models.map((model) => model.id ?? "");
}

describe("model catalog startup switch and RPC refresh", () => {
	test("host option keeps host start quiet and an explicit request fetches once per provider without waiting", async () => {
		const server = await startCatalogServer();
		servers.push(server);
		server.holdResponses();
		const temp = makeRoot();
		const { host, sessionId } = await startHost(server, {
			root: temp.root,
			agentDir: temp.agentDir,
			args: ["--no-startup-model-catalog-refresh"],
		});

		host.send({ id: "protocol", type: "get_protocol_info" });
		const protocol = await waitForLine(host, (line) => line.type === "response" && line.id === "protocol");
		expect((protocol.data as { capabilities?: string[] }).capabilities).toContain("model_catalog_refresh_v1");

		await waitWithoutCatalogRequests(server, {});

		host.send({ id: "models-refresh", type: "get_available_models", sessionId, refresh: true });
		const reply = await waitForLine(host, (line) => line.type === "response" && line.id === "models-refresh");
		expect(reply.success, JSON.stringify(reply)).toBe(true);
		expect(modelIds(reply)).not.toContain(REMOTE_MODELS.anthropic);
		expect(modelIds(reply)).not.toContain(REMOTE_MODELS.openai);

		await waitForCounts(server, 1);
		expect(server.counts).toEqual({ anthropic: 1, openai: 1 });

		server.releaseResponses();
		const changed = await waitForLine(host, (line) => line.type === "available_models_changed");
		expect(changed.sessionId).toBe(sessionId);

		host.send({ id: "models-after", type: "get_available_models", sessionId });
		const after = await waitForLine(host, (line) => line.type === "response" && line.id === "models-after");
		expect(after.success).toBe(true);
		expect(modelIds(after)).toEqual(expect.arrayContaining([REMOTE_MODELS.anthropic, REMOTE_MODELS.openai]));
		expect(server.counts).toEqual({ anthropic: 1, openai: 1 });
	});

	test("environment switch keeps host start quiet while an explicit request still refreshes", async () => {
		const server = await startCatalogServer();
		servers.push(server);
		server.holdResponses();
		const temp = makeRoot();
		const { host, sessionId } = await startHost(server, {
			root: temp.root,
			agentDir: temp.agentDir,
			extraEnv: { SENPI_SKIP_STARTUP_MODEL_CATALOG_REFRESH: "1" },
		});

		host.send({ id: "protocol", type: "get_protocol_info" });
		await waitForLine(host, (line) => line.type === "response" && line.id === "protocol");
		await waitWithoutCatalogRequests(server, {});

		host.send({ id: "models-env-switch", type: "get_available_models", sessionId, refresh: true });
		const reply = await waitForLine(host, (line) => line.type === "response" && line.id === "models-env-switch");
		expect(reply.success, JSON.stringify(reply)).toBe(true);
		await waitForCounts(server, 1);
		expect(server.counts).toEqual({ anthropic: 1, openai: 1 });
		server.releaseResponses();
		await waitForLine(host, (line) => line.type === "available_models_changed");
	});

	test("offline returns the saved list at once without error and makes no catalog request", async () => {
		const server = await startCatalogServer();
		servers.push(server);
		const temp = makeRoot();
		const { host, sessionId } = await startHost(server, {
			root: temp.root,
			agentDir: temp.agentDir,
			args: ["--no-startup-model-catalog-refresh"],
			extraEnv: { PI_OFFLINE: "1" },
		});

		host.send({ id: "protocol-offline", type: "get_protocol_info" });
		await waitForLine(host, (line) => line.type === "response" && line.id === "protocol-offline");
		expect(server.counts).toEqual({});

		host.send({ id: "models-offline", type: "get_available_models", sessionId, refresh: true });
		const reply = await waitForLine(host, (line) => line.type === "response" && line.id === "models-offline");
		expect(reply.success, JSON.stringify(reply)).toBe(true);
		expect(modelIds(reply).length).toBeGreaterThan(0);
		host.send({ id: "protocol-after-offline", type: "get_protocol_info" });
		await waitForLine(host, (line) => line.type === "response" && line.id === "protocol-after-offline");
		expect(server.counts).toEqual({});
		expect(host.lines.some((line) => line.type === "available_models_changed")).toBe(false);
		expect(host.lines.some((line) => line.type === "rpc_error")).toBe(false);
	});

	test("a second host in the same agent dir makes no request during the first flight or the pause", async () => {
		const server = await startCatalogServer();
		servers.push(server);
		server.holdResponses();
		const temp = makeRoot();
		const first = await startHost(server, {
			root: temp.root,
			agentDir: temp.agentDir,
			args: ["--no-startup-model-catalog-refresh"],
		});
		const second = await startHost(server, {
			root: temp.root,
			agentDir: temp.agentDir,
			args: ["--no-startup-model-catalog-refresh"],
			preload: temp.preload,
		});
		first.host.send({ id: "first-refresh", type: "get_available_models", sessionId: first.sessionId, refresh: true });
		await waitForLine(first.host, (line) => line.type === "response" && line.id === "first-refresh");
		await waitForCounts(server, 1);
		expect(server.counts).toEqual({ anthropic: 1, openai: 1 });

		second.host.send({
			id: "second-during-flight",
			type: "get_available_models",
			sessionId: second.sessionId,
			refresh: true,
		});
		const duringFlight = await waitForLine(
			second.host,
			(line) => line.type === "response" && line.id === "second-during-flight",
		);
		expect(duringFlight.success).toBe(true);
		await waitWithoutCatalogRequests(server, { anthropic: 1, openai: 1 });

		server.releaseResponses();
		await waitForLine(first.host, (line) => line.type === "available_models_changed");
		second.host.send({
			id: "second-after-pause",
			type: "get_available_models",
			sessionId: second.sessionId,
			refresh: true,
		});
		const afterPause = await waitForLine(
			second.host,
			(line) => line.type === "response" && line.id === "second-after-pause",
		);
		expect(afterPause.success).toBe(true);
		await waitWithoutCatalogRequests(server, { anthropic: 1, openai: 1 });
	});

	test("without the switch, host start still refreshes once per credentialed provider", async () => {
		const server = await startCatalogServer();
		servers.push(server);
		const temp = makeRoot();
		const { host, sessionId } = await startHost(server, { root: temp.root, agentDir: temp.agentDir });
		await waitForCounts(server, 1);
		expect(server.counts).toEqual({ anthropic: 1, openai: 1 });

		host.send({ id: "models-without-switch", type: "get_available_models", sessionId, refresh: true });
		const reply = await waitForLine(host, (line) => line.type === "response" && line.id === "models-without-switch");
		expect(reply.success).toBe(true);
		await waitWithoutCatalogRequests(server, { anthropic: 1, openai: 1 });
	});

	test("an already-running second host reloads the saved catalog from disk for get_available_models and set_model", async () => {
		const server = await startCatalogServer();
		servers.push(server);
		server.holdResponses();
		const temp = makeRoot();
		const first = await startHost(server, {
			root: temp.root,
			agentDir: temp.agentDir,
			args: ["--no-startup-model-catalog-refresh"],
		});
		const second = await startHost(server, {
			root: temp.root,
			agentDir: temp.agentDir,
			args: ["--no-startup-model-catalog-refresh"],
			preload: temp.preload,
		});
		await waitWithoutCatalogRequests(server, {});

		first.host.send({ id: "first-refresh", type: "get_available_models", sessionId: first.sessionId, refresh: true });
		await waitForLine(first.host, (line) => line.type === "response" && line.id === "first-refresh");
		await waitForCounts(server, 1);
		server.releaseResponses();
		await waitForLine(first.host, (line) => line.type === "available_models_changed");

		second.host.send({ id: "second-models", type: "get_available_models", sessionId: second.sessionId });
		const secondModels = await waitForLine(
			second.host,
			(line) => line.type === "response" && line.id === "second-models",
		);
		expect(secondModels.success, JSON.stringify(secondModels)).toBe(true);
		expect(modelIds(secondModels)).toEqual(expect.arrayContaining([REMOTE_MODELS.anthropic, REMOTE_MODELS.openai]));

		second.host.send({
			id: "second-set-model",
			type: "set_model",
			sessionId: second.sessionId,
			provider: "anthropic",
			modelId: REMOTE_MODELS.anthropic,
			scope: "session",
		});
		const setModel = await waitForLine(
			second.host,
			(line) => line.type === "response" && line.id === "second-set-model",
		);
		expect(setModel.success, JSON.stringify(setModel)).toBe(true);
		expect((setModel.data as { id?: string } | undefined)?.id).toBe(REMOTE_MODELS.anthropic);
		expect(server.counts).toEqual({ anthropic: 1, openai: 1 });
	});

	test("a failure persists across host restarts and keeps the saved catalog", async () => {
		const server = await startCatalogServer();
		servers.push(server);
		const temp = makeRoot();
		const savedId = "anthropic-saved-model";
		writeFileSync(
			join(temp.agentDir, "models-store.json"),
			JSON.stringify({
				anthropic: {
					models: [savedCatalogModel("anthropic", savedId)],
					checkedAt: Date.now() - 5 * 60 * 60_000,
				},
			}),
		);
		server.failRequests(500);

		const first = await startHost(server, {
			root: temp.root,
			agentDir: temp.agentDir,
			args: ["--no-startup-model-catalog-refresh"],
		});
		await waitWithoutCatalogRequests(server, {});
		first.host.send({
			id: "failing-refresh",
			type: "get_available_models",
			sessionId: first.sessionId,
			refresh: true,
		});
		const failingReply = await waitForLine(
			first.host,
			(line) => line.type === "response" && line.id === "failing-refresh",
		);
		expect(failingReply.success).toBe(true);
		expect(modelIds(failingReply)).toContain(savedId);
		await waitForStoredCatalog(temp.agentDir, (entries) =>
			Object.values(entries).every((entry) => typeof entry.failedAt === "number"),
		);
		expect(server.counts).toEqual({ anthropic: 3, openai: 3 });
		const stored = JSON.parse(readFileSync(join(temp.agentDir, "models-store.json"), "utf8")) as Record<
			string,
			{ models?: Array<{ id?: string }>; failedAt?: number }
		>;
		expect(stored.anthropic?.models?.map((entry) => entry.id)).toContain(savedId);
		await first.host.stop();

		const second = await startHost(server, {
			root: temp.root,
			agentDir: temp.agentDir,
			args: ["--no-startup-model-catalog-refresh"],
			preload: temp.preload,
		});
		await waitWithoutCatalogRequests(server, { anthropic: 3, openai: 3 });
		second.host.send({
			id: "paused-refresh",
			type: "get_available_models",
			sessionId: second.sessionId,
			refresh: true,
		});
		const pausedReply = await waitForLine(
			second.host,
			(line) => line.type === "response" && line.id === "paused-refresh",
		);
		expect(pausedReply.success).toBe(true);
		expect(modelIds(pausedReply)).toContain(savedId);
		await waitWithoutCatalogRequests(server, { anthropic: 3, openai: 3 });
	});
});
