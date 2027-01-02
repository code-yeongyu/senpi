// Retention contract (senpi#9148): the process-wide MCP service and its server connections outlive the classic
// sessions they serve, and a connection stays shared across them. Once a session is released (/new, /resume, fork),
// nothing the service keeps for that connection, for a startup connect still blocked, or for its latest attach may
// hold that session; and a connection whose opening session retired never reads that session's context to admit a
// live successor's request.

import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { ProviderScope, runWithProviderScope } from "@earendil-works/pi-ai/node/provider-scope";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ENV_AGENT_DIR } from "../../src/config.ts";
import { createEventBus } from "../../src/core/event-bus.ts";
import mcpExtension from "../../src/core/extensions/builtin/mcp/index.ts";
import { getMcpService, resetMcpServiceForTests } from "../../src/core/extensions/builtin/mcp/service.ts";
import { MCP_STARTUP_TIMEOUT_ENV } from "../../src/core/extensions/builtin/mcp/startup-race.ts";
import toolSearchExtension from "../../src/core/extensions/builtin/tool-search/index.ts";
import { createExtensionRuntime, loadExtensionFromFactory } from "../../src/core/extensions/loader.ts";
import { StaleExtensionContextError } from "../../src/core/extensions/stale-context-error.ts";
import type { Extension, ExtensionToolContext } from "../../src/core/extensions/types.ts";
import { createRuntimeFixture } from "../suite/agent-session-runtime-support.ts";
import { type CapturingPi, capturingPi, registeredTool, testContext, textContent } from "./fixtures/register-call.ts";
import { sharingHttpFixture } from "./fixtures/sharing-http.ts";
import {
	awaitMcpConnected,
	cleanupRoots,
	makeRoot,
	readCounter,
	requiredPid,
	setConfig,
	stdioServer,
	type TestRoot,
	writeProjectConfig,
} from "./fixtures/service-lifecycle.ts";

const TOOL = "mcp_fx_tool_1";
const PROJECT_SERVER = { ...stdioServer(["--tools", "1"]), exposure: "direct", lifecycle: "eager" };
const WAIT_MS = 10_000;
const cleanups: Array<() => Promise<void> | void> = [];
const rootCleanups: Array<() => Promise<void>> = [];
const createRuntimeForTest = createRuntimeFixture(cleanups);
const originalAgentDir = process.env[ENV_AGENT_DIR];
let root: TestRoot;

beforeEach(() => {
	resetMcpServiceForTests();
	root = makeRoot("retired-session-retention", rootCleanups);
	process.env[ENV_AGENT_DIR] = root.agentDir;
});

afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()?.();
	await getMcpService().dispose("quit");
	resetMcpServiceForTests();
	vi.unstubAllEnvs();
	if (originalAgentDir === undefined) delete process.env[ENV_AGENT_DIR];
	else process.env[ENV_AGENT_DIR] = originalAgentDir;
	await cleanupRoots(rootCleanups);
});

it("releases every replaced session while the next one reuses the shared server connection", async () => {
	const spawns = join(root.agentDir, "spawns.txt");
	configureServer(["--spawn-counter-file", spawns]);
	const runtime = await openRuntime();
	await untilRegistered(runtime);
	const connection = getMcpService().getConnection("fx");
	const replaced: WeakRef<object>[] = [];
	for (let replacement = 0; replacement < 3; replacement++) {
		replaced.push(new WeakRef(runtime.session));
		expect((await runtime.newSession()).cancelled).toBe(false);
		await runtime.session.bindExtensions({});
		await untilRegistered(runtime);
	}
	expect(getMcpService().getConnection("fx")).toBe(connection);
	expect(await readCounter(spawns)).toBe(1);
	await expectReleased(replaced);
});

// senpi#9878: in an RPC host each session has an MCP service of its own, which must go with the session.
it("releases every replaced session of a host, whose MCP service is its own", async () => {
	configureServer([], { lifecycle: "lazy" });
	const scope = new ProviderScope();
	cleanups.push(() => scope.close());
	await runWithProviderScope(scope, async () => {
		const runtime = await openRuntime();
		const replaced: WeakRef<object>[] = [];
		for (let replacement = 0; replacement < 3; replacement++) {
			replaced.push(new WeakRef(runtime.session.sessionManager));
			expect((await runtime.newSession()).cancelled).toBe(false);
			await runtime.session.bindExtensions({});
		}
		await expectReleased(replaced);
	});
});

it("releases replaced sessions while their server's startup connect is still blocked", async () => {
	// A zero startup window backgrounds the connect, and the gate holds the server's initialize reply until it opens.
	vi.stubEnv(MCP_STARTUP_TIMEOUT_ENV, "0");
	const gate = join(root.agentDir, "start-gate");
	configureServer(["--start-gate", gate], { connectTimeoutMs: 60_000 });
	const runtime = await openRuntime();
	await untilConnecting("fx");
	const replaced: WeakRef<object>[] = [];
	for (let replacement = 0; replacement < 2; replacement++) {
		replaced.push(new WeakRef(runtime.session));
		expect((await runtime.newSession()).cancelled).toBe(false);
		await runtime.session.bindExtensions({});
	}
	expect(getMcpService().getConnection("fx")?.state).toBe("connecting");
	await expectReleased(replaced);
	// The connect the first session started still lands its catalog in the session that is live now.
	writeFileSync(gate, "");
	await untilRegistered(runtime);
});

it("lets a released session go before any successor attaches, keeping the service's attach record", async () => {
	configureServer();
	const released = await releasedLoneSession();
	expect(getMcpService().getSnapshot()).toMatchObject({
		disposed: false,
		hasSessionContext: true,
		connectionCount: 1,
	});
	await expectReleased([released]);
});

it("admits a reused project server under its live successor's own trust once the opening session retired", async () => {
	const pid = await retiredProjectOpener();
	const successor = await attachPeer(root.cwd);
	expect(requiredPid(getMcpService(), "proj")).toBe(pid);
	await expect(callProjectTool(successor.pi, "after-retire")).resolves.toContain("fixture tool_1 value=after-retire");
	// Withdrawn trust refuses at once: the successor's decision is read fresh, never a cached grant.
	successor.distrust();
	await expect(callProjectTool(successor.pi, "untrusted")).rejects.toThrow("the project is not trusted");
});

it("runs a project server of its own for a peer from another project, on that project's trust", async () => {
	const elsewhere = join(dirname(root.cwd), "elsewhere");
	writeProjectConfig(elsewhere, { proj: PROJECT_SERVER });
	const pid = await retiredProjectOpener();
	const stranger = await attachPeer(elsewhere);
	expect(await getMcpService().whenAttachSettled(WAIT_MS)).toBe("settled");
	// The same declaration in another folder: neither the process nor the trust read moves across (senpi#9615).
	expect(getMcpService().getConnection("proj", stranger.pi)?.getRootPid()).not.toBe(pid);
	expect(await callProjectTool(stranger.pi, "elsewhere")).toContain("elsewhere");
});

it("never re-keys a connection as a session released while its queued credential re-key waited", async () => {
	const fixture = await sharingHttpFixture();
	try {
		setConfig(root, {
			fx: {
				type: "http",
				url: fixture.url,
				auth: "bearer",
				bearerTokenEnv: "MCP_DEMO_ACCOUNT",
				exposure: "search",
				requestTimeoutMs: 2000,
			},
		});
		const service = getMcpService();
		const env = { MCP_DEMO_ACCOUNT: "account-a" };
		const declarer = retirableContext(root.cwd);
		const declarerPi = capturingPi();
		await service.attachSession({ type: "session_start", reason: "startup" }, declarer.ctx, declarerPi, {
			agentDir: root.agentDir,
			env,
		});
		expect(await service.whenAttachSettled(WAIT_MS)).toBe("settled");
		// A peer's attach holds the queue: it reads its session history, which waits for the gate.
		const historyRead = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const peerPi = capturingPi();
		const history = {
			getEntries: async () => {
				historyRead.resolve();
				await gate.promise;
				return [];
			},
		};
		const peerAttach = service.attachSession(
			{ type: "session_start", reason: "new" },
			{ cwd: root.cwd, isProjectTrusted: () => true, sessionManager: history },
			peerPi,
			{ agentDir: root.agentDir, env: { MCP_DEMO_ACCOUNT: "account-a" } },
		);
		await historyRead.promise;
		// The declarer's account changes, so this reconnect queues a credential re-key behind the peer's attach.
		env.MCP_DEMO_ACCOUNT = "account-b";
		const reconnect = service.reconnectServer("fx");
		// Both sessions go (/new), and the declarer retires before the queued re-key runs.
		await service.releaseSession(declarerPi);
		declarer.retire();
		await service.releaseSession(peerPi);
		gate.resolve();
		await peerAttach;
		const outcome = await reconnect.then(
			() => "reconnected",
			(error: unknown) => error,
		);
		expect(declarer.staleReads()).toBe(0);
		expect(outcome).toBe("reconnected");
		// With no live session the re-key waits for the next attach; the connection stays for it.
		expect(service.getSnapshot().connectionCount).toBe(1);
	} finally {
		await getMcpService().dispose("quit");
		await fixture.close();
	}
});

function configureServer(extraArgs: readonly string[] = [], overrides: Record<string, unknown> = {}): void {
	setConfig(root, {
		fx: { ...stdioServer(["--tools", "1", ...extraArgs]), exposure: "direct", lifecycle: "eager", ...overrides },
	});
}

/** A real runtime over the faux provider that loads only the builtins this contract involves. */
async function openRuntime() {
	writeFileSync(join(root.cwd, "settings.json"), JSON.stringify({ enabledBuiltinExtensions: ["tool-search", "mcp"] }));
	const { runtime } = await createRuntimeForTest(() => {}, { cwd: root.cwd });
	return runtime;
}

function untilRegistered(runtime: { readonly session: { getAllTools(): readonly { name: string }[] } }): Promise<void> {
	const registered = () => runtime.session.getAllTools().some(({ name }) => name === TOOL);
	return new Promise((resolve, reject) => {
		const timeout = setTimeout(() => {
			unsubscribe();
			reject(new Error(`${TOOL} never registered in the live session`));
		}, WAIT_MS);
		const unsubscribe = getMcpService().onMcpRegistrationChanged(() => {
			if (!registered()) return;
			clearTimeout(timeout);
			unsubscribe();
			resolve();
		});
		if (!registered()) return;
		clearTimeout(timeout);
		unsubscribe();
		resolve();
	});
}

function untilConnecting(name: string): Promise<void> {
	const service = getMcpService();
	return new Promise((resolve, reject) => {
		const timeout = setTimeout(() => {
			unsubscribe();
			reject(new Error(`${name} never started connecting`));
		}, WAIT_MS);
		const unsubscribe = service.onServerStateChanged((event) => {
			if (event.serverName !== name || event.state !== "connecting") return;
			clearTimeout(timeout);
			unsubscribe();
			resolve();
		});
		if (service.getConnection(name)?.state !== "connecting") return;
		clearTimeout(timeout);
		unsubscribe();
		resolve();
	});
}

/** Real tool-search and MCP loads attach one session and connect, then shut it down for /new with no successor. */
async function releasedLoneSession(): Promise<WeakRef<object>> {
	const extensionRuntime = createExtensionRuntime();
	const events = createEventBus();
	const extensions = [
		await loadExtensionFromFactory(toolSearchExtension, root.cwd, events, extensionRuntime, "<builtin:tool-search>"),
		await loadExtensionFromFactory(mcpExtension, root.cwd, events, extensionRuntime, "<builtin:mcp>"),
	];
	const ctx = { cwd: root.cwd, isProjectTrusted: () => true, hasUI: false };
	const mcp = extensions[1];
	if (mcp === undefined) throw new Error("MCP builtin did not load");
	await emit(mcp, "session_start", { type: "session_start", reason: "startup" }, ctx);
	await getMcpService().whenAttachSettled(WAIT_MS);
	await awaitMcpConnected(getMcpService(), "fx");
	// A turn points the service's elicitation UI and form presentation at this session.
	const turn = { type: "before_agent_start", prompt: "turn", systemPrompt: "", systemPromptOptions: {} };
	await emit(mcp, "before_agent_start", turn, ctx);
	await emit(mcp, "session_shutdown", { type: "session_shutdown", reason: "new" }, ctx);
	return new WeakRef(ctx);
}

async function emit(extension: Extension, name: string, event: unknown, ctx: unknown): Promise<void> {
	for (const handler of extension.handlers.get(name) ?? []) await handler(event, ctx);
}

/** The session that opens `proj` from `root.cwd` attaches and lists its tools, then is released and retired. */
async function retiredProjectOpener(): Promise<number> {
	writeProjectConfig(root.cwd, { proj: PROJECT_SERVER });
	const service = getMcpService();
	const opener = retirableContext(root.cwd);
	const openerPi = capturingPi();
	await service.attachSession({ type: "session_start", reason: "startup" }, opener.ctx, openerPi, {
		agentDir: root.agentDir,
	});
	await awaitMcpConnected(service, "proj");
	await service.whenAttachSettled(WAIT_MS);
	await service.releaseSession(openerPi);
	opener.retire();
	return requiredPid(service, "proj");
}

async function attachPeer(cwd: string) {
	const peer = retirableContext(cwd);
	const pi = capturingPi();
	await getMcpService().attachSession({ type: "session_start", reason: "new" }, peer.ctx, pi, {
		agentDir: root.agentDir,
	});
	return { ...peer, pi };
}

/** A session context whose getters throw once retired, as a retired extension generation's do, counting each read. */
function retirableContext(cwd: string) {
	let retired = false;
	let trusted = true;
	let staleReads = 0;
	const live = () => {
		if (!retired) return;
		staleReads += 1;
		throw new StaleExtensionContextError("retired session context");
	};
	return {
		ctx: {
			get cwd() {
				live();
				return cwd;
			},
			isProjectTrusted: () => {
				live();
				return trusted;
			},
			refreshProjectTrust: async () => {
				live();
				return trusted;
			},
		},
		retire: () => {
			retired = true;
		},
		distrust: () => {
			trusted = false;
		},
		staleReads: () => staleReads,
	};
}

async function callProjectTool(pi: CapturingPi, value: string): Promise<string> {
	const result = await registeredTool(pi, "mcp_proj_tool_1").execute(
		`call-${value}`,
		{ value },
		undefined,
		undefined,
		testContext() as ExtensionToolContext,
	);
	return textContent(result);
}

async function expectReleased(replaced: readonly WeakRef<object>[]): Promise<void> {
	// WeakRef targets are kept alive through the job that created the reference.
	await new Promise<void>((resolve) => setImmediate(resolve));
	setFlagsFromString("--expose-gc");
	runInNewContext("gc")();
	expect(replaced.filter((ref) => ref.deref() !== undefined)).toHaveLength(0);
}
