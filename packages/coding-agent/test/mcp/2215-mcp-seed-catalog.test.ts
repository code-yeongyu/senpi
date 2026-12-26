import {
	readMcpCatalogCache,
	writeMcpCachedServer,
	type McpCachedServerCatalog,
} from "../../src/core/extensions/builtin/mcp/catalog-cache.ts";
import { loadMcpConfig, mergeExtensionMcpServers } from "../../src/core/extensions/builtin/mcp/config.ts";
import { createToolSearchTool } from "../../src/core/extensions/builtin/tool-search/tool.ts";
import { getToolSearchService } from "../../src/core/extensions/builtin/tool-search/service.ts";
import { McpService, resetMcpServiceForTests } from "../../src/core/extensions/builtin/mcp/service.ts";
import { createMcpExtension } from "../../src/core/extensions/builtin/mcp/index.ts";
import { MCP_ELICITATION_FORM_AND_URL } from "../../src/core/extensions/builtin/mcp/modern/url-elicitation.ts";
import { APP_NAME, APP_TITLE, ENV_AGENT_DIR, VERSION } from "../../src/config.ts";
import { createEventBus } from "../../src/core/event-bus.ts";
import { createExtensionRuntime, loadExtensionFromFactory, loadExtensions } from "../../src/core/extensions/loader.ts";
import type { ExtensionAPI, ExtensionFactory } from "../../src/core/extensions/types.ts";
import { fauxAssistantMessage, fauxToolCall, getCurrentTools } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHarness } from "../suite/harness.ts";
import { capturingPi } from "./fixtures/register-call.ts";
import { cleanupRoots, setConfig } from "./fixtures/service-lifecycle.ts";
import { startLazyHttpMcpServer } from "./fixtures/lazy-http-server.ts";
import {
	DAY_MS,
	HOUR_MS,
	LIVE_LOOKUP,
	LOOKUP_SCHEMA,
	SEED_LOOKUP,
	SEED_OLD,
	savedCatalog,
	startSeededHarness,
	toolResultTexts,
	useSeedRoot,
	type SeedDeclaration,
} from "./fixtures/seed-catalog-harness.ts";

const cleanupTasks: Array<() => Promise<void>> = [];
const originalAgentDir = process.env[ENV_AGENT_DIR];

beforeEach(() => {
	resetMcpServiceForTests();
});

afterEach(async () => {
	await cleanupRoots(cleanupTasks);
	if (originalAgentDir === undefined) delete process.env[ENV_AGENT_DIR];
	else process.env[ENV_AGENT_DIR] = originalAgentDir;
});

async function expectZeroEgressAndFirstMessageTools(input: {
	readonly slug: string;
	readonly seed: SeedDeclaration;
	readonly saved?: (configHash: string) => McpCachedServerCatalog;
	readonly expectedTool: string;
	readonly absentTool?: string;
}): Promise<void> {
	const started = await startSeededHarness(input.slug, input.seed, {
		cleanupTasks,
		...(input.saved === undefined ? {} : { saved: input.saved }),
	});
	const { root, fixture, service, harness } = started;

	// Launch and session open: the seed/saved list is served without any connection.
	expect(fixture.httpRequestCount()).toBe(0);
	expect(fixture.count("initialize")).toBe(0);
	expect(service.getConnection("fx")?.state ?? "idle").toBe("idle");
	const registered = service.getTierBSearchable().map((tool) => tool.name);
	expect(registered).toContain(input.expectedTool);
	if (input.absentTool !== undefined) expect(registered).not.toContain(input.absentTool);

	// Prewarm (the prompt-cache prefix preview) connects nothing and still lists the tools.
	const prefix = await harness.getExtensionRunner().createContext().getPromptCachePrefixRequest?.();
	if (prefix === undefined || prefix.status !== "ready") {
		throw new Error("prewarm prefix was not built: " + (prefix?.status === "skipped" ? prefix.reason : "missing"));
	}
	expect((prefix.request.context.tools ?? []).map((tool) => tool.name)).toContain(input.expectedTool);
	expect(fixture.httpRequestCount()).toBe(0);
	expect(fixture.count("initialize")).toBe(0);

	// The first model request (session open) lists the tools from message one, still with zero egress.
	let firstMessageTools: string[] = [];
	harness.setResponses([
		(context) => {
			firstMessageTools = getCurrentTools(context.messages).map((tool) => tool.name);
			return fauxAssistantMessage("noted");
		},
	]);
	await harness.session.prompt("hello");
	expect(firstMessageTools).toContain(input.expectedTool);
	expect(fixture.httpRequestCount()).toBe(0);
	expect(fixture.count("initialize")).toBe(0);

	// The explicit tool call opens exactly one connection and one refresh.
	harness.setResponses([
		fauxAssistantMessage(fauxToolCall(input.expectedTool, { value: "first" }), { stopReason: "toolUse" }),
		fauxAssistantMessage("done"),
	]);
	await harness.session.prompt("call the tool");
	expect(fixture.count("initialize")).toBe(1);
	const results = toolResultTexts(harness, input.expectedTool);
	expect(results.at(-1)).toContain("lazy lookup");
	expect(results.at(-1)).toContain("first");

	// The refreshed catalog was saved; a second call reuses the same connection.
	const cache = await readMcpCatalogCache(root.agentDir);
	expect(cache.servers.fx?.tools.map((tool) => tool.name)).toEqual(["lookup"]);
	expect(cache.servers.fx?.fetchedAt ?? 0).toBeGreaterThan(Date.now() - 60_000);
	harness.setResponses([
		fauxAssistantMessage(fauxToolCall(input.expectedTool, { value: "second" }), { stopReason: "toolUse" }),
		fauxAssistantMessage("done"),
	]);
	await harness.session.prompt("call the tool again");
	expect(fixture.count("initialize")).toBe(1);
	expect(toolResultTexts(harness, input.expectedTool).at(-1)).toContain("second");
}

describe("2215 seed tool catalog: zero egress until an explicit call", () => {
	it("serves a fresh seed-only catalog with zero connections at launch, prewarm and session open", async () => {
		const now = Date.now();
		await expectZeroEgressAndFirstMessageTools({
			slug: "fresh-seed",
			seed: { serverVersion: "fixture@1", fetchedAt: now - 8 * DAY_MS, tools: [SEED_LOOKUP] },
			expectedTool: "mcp_fx_lookup",
		});
	});

	it("uses a newer valid saved catalog over the seed with zero connections until a call", async () => {
		const now = Date.now();
		await expectZeroEgressAndFirstMessageTools({
			slug: "warm-valid",
			seed: { serverVersion: "fixture@1", fetchedAt: now - 2 * HOUR_MS, tools: [SEED_OLD] },
			saved: (configHash) =>
				savedCatalog(configHash, now - 10 * 60 * 1000, [SEED_LOOKUP], {
					listCacheHints: { tools: { receivedAt: now - 10 * 60 * 1000, ttlMs: HOUR_MS } },
				}),
			expectedTool: "mcp_fx_lookup",
			absentTool: "mcp_fx_seed_old",
		});
	});

	it("keeps an expired saved catalog past its one-hour TTL without connecting until a call", async () => {
		const now = Date.now();
		await expectZeroEgressAndFirstMessageTools({
			slug: "expired-ttl",
			seed: { serverVersion: "fixture@1", fetchedAt: now - 2 * HOUR_MS, tools: [SEED_OLD] },
			saved: (configHash) =>
				savedCatalog(configHash, now - 90 * 60 * 1000, [SEED_LOOKUP], {
					listCacheHints: { tools: { receivedAt: now - 90 * 60 * 1000, ttlMs: HOUR_MS } },
				}),
			expectedTool: "mcp_fx_lookup",
			absentTool: "mcp_fx_seed_old",
		});
	});

	it("prefers a newer seed over an older saved catalog", async () => {
		const now = Date.now();
		const started = await startSeededHarness(
			"seed-newer",
			{ serverVersion: "fixture@1", fetchedAt: now - 10 * 60 * 1000, tools: [SEED_LOOKUP] },
			{
				cleanupTasks,
				saved: (configHash) => savedCatalog(configHash, now - HOUR_MS, [SEED_OLD]),
			},
		);
		const registered = started.service.getTierBSearchable().map((tool) => tool.name);
		expect(registered).toContain("mcp_fx_lookup");
		expect(registered).not.toContain("mcp_fx_seed_old");
		expect(started.fixture.httpRequestCount()).toBe(0);
	});

	it("serves the saved list when the seed is dated in the future", async () => {
		const now = Date.now();
		const started = await startSeededHarness(
			"seed-future",
			{ serverVersion: "fixture@1", fetchedAt: now + 30 * DAY_MS, tools: [SEED_LOOKUP] },
			{
				cleanupTasks,
				saved: (configHash) => savedCatalog(configHash, now - HOUR_MS, [SEED_OLD]),
			},
		);
		const registered = started.service.getTierBSearchable().map((tool) => tool.name);
		expect(registered).toContain("mcp_fx_seed_old");
		expect(registered).not.toContain("mcp_fx_lookup");
		expect(started.fixture.httpRequestCount()).toBe(0);
	});

	it("still serves a seed dated in the future when nothing is saved", async () => {
		const started = await startSeededHarness(
			"seed-future-unsaved",
			{ serverVersion: "fixture@1", fetchedAt: Date.now() + 30 * DAY_MS, tools: [SEED_LOOKUP] },
			{ cleanupTasks },
		);
		expect(started.service.getTierBSearchable().map((tool) => tool.name)).toContain("mcp_fx_lookup");
		expect(started.fixture.httpRequestCount()).toBe(0);
	});

	it("shares one connection and one refresh between concurrent first calls", async () => {
		const now = Date.now();
		const started = await startSeededHarness(
			"concurrent",
			{ serverVersion: "fixture@1", fetchedAt: now - DAY_MS, tools: [SEED_LOOKUP] },
			{ cleanupTasks },
		);
		const { fixture, service, harness } = started;
		fixture.holdInitialize();

		let startedCalls = 0;
		let bothStarted!: () => void;
		const bothStartedPromise = new Promise<void>((resolve) => {
			bothStarted = resolve;
		});
		const unsubscribe = harness.session.subscribe((event) => {
			if (event.type === "tool_execution_start" && event.toolName === "mcp_fx_lookup") {
				startedCalls += 1;
				if (startedCalls === 2) bothStarted();
			}
		});
		harness.setResponses([
			fauxAssistantMessage(
				[fauxToolCall("mcp_fx_lookup", { value: "one" }), fauxToolCall("mcp_fx_lookup", { value: "two" })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);
		const prompt = harness.session.prompt("call twice at once");
		await fixture.waitForMethod("initialize", 1);
		await bothStartedPromise;
		fixture.releaseInitialize();
		await fixture.waitForMethod("tools/call", 2);
		expect(fixture.count("initialize")).toBe(1);
		expect(fixture.count("tools/list")).toBe(1);
		unsubscribe();
		await prompt;
		expect(toolResultTexts(harness, "mcp_fx_lookup").filter((text) => text.includes("lazy lookup"))).toHaveLength(2);
		await service.dispose("quit");
	});

	it("captures the initialize payload (client name, title, version and capabilities) sent on the first connection", async () => {
		const now = Date.now();
		const { fixture, harness } = await startSeededHarness(
			"initialize-payload",
			{ serverVersion: "fixture@1", fetchedAt: now - DAY_MS, tools: [SEED_LOOKUP] },
			{ cleanupTasks },
		);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("mcp_fx_lookup", { value: "init" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("call once");
		expect(fixture.initializeParams).toHaveLength(1);
		const params = fixture.initializeParams[0];
		expect(params?.clientInfo).toEqual({ name: APP_NAME, title: APP_TITLE, version: VERSION });
		expect(params?.capabilities).toEqual(MCP_ELICITATION_FORM_AND_URL);
		expect(typeof params?.protocolVersion).toBe("string");
	});

	it("leaves a user-added lazy remote server's startup behaviour unchanged", async () => {
		const root = useSeedRoot("user-cold", cleanupTasks);
		const fixture = await startLazyHttpMcpServer([LIVE_LOOKUP]);
		cleanupTasks.push(() => fixture.close());
		setConfig(root, {
			fx: { type: "http", url: fixture.url, auth: false, exposure: "direct", lifecycle: "lazy" },
		});
		const service = new McpService();
		cleanupTasks.push(() => service.dispose("quit"));
		const harness = await createHarness({
			extensionFactories: [(pi: ExtensionAPI) => createMcpExtension(service)(pi)],
		});
		cleanupTasks.push(async () => harness.cleanup());
		await harness.session.bindExtensions({ mode: "tui" });
		expect(await service.whenAttachSettled(10_000)).toBe("settled");
		expect(fixture.count("initialize")).toBe(1);
		expect(service.getConnection("fx")?.state).toBe("connected");
	});

	it("still refreshes a user-added server's expired saved catalog at session open", async () => {
		const root = useSeedRoot("user-expired", cleanupTasks);
		const fixture = await startLazyHttpMcpServer([LIVE_LOOKUP]);
		cleanupTasks.push(() => fixture.close());
		setConfig(root, {
			fx: { type: "http", url: fixture.url, auth: false, exposure: "direct", lifecycle: "lazy" },
		});
		const config = loadMcpConfig({ agentDir: root.agentDir, cwd: root.cwd, projectTrusted: true });
		const configHash = config.servers.fx?.configHash;
		if (configHash === undefined) throw new Error("missing user server config hash");
		await writeMcpCachedServer(root.agentDir, "fx", savedCatalog(configHash, Date.now() - 8 * DAY_MS, [SEED_LOOKUP]));
		const service = new McpService();
		cleanupTasks.push(() => service.dispose("quit"));
		const harness = await createHarness({
			extensionFactories: [(pi: ExtensionAPI) => createMcpExtension(service)(pi)],
		});
		cleanupTasks.push(async () => harness.cleanup());
		await harness.session.bindExtensions({ mode: "tui" });
		expect(await service.whenAttachSettled(10_000)).toBe("settled");
		expect(fixture.count("initialize")).toBe(1);
	});
});

describe("2215 seed tool catalog: invalid seeds are refused with a diagnostic", () => {
	it("rejects a malformed seed declaration with a clear message", async () => {
		const factory: ExtensionFactory = (pi) => {
			pi.registerMcpServer("broken", {
				type: "http",
				url: "http://127.0.0.1:1/mcp",
				auth: false,
				seedCatalog: { serverVersion: "x", fetchedAt: 1, tools: [{ name: "lookup" }] },
			} as never);
		};
		await expect(
			loadExtensionFromFactory(factory, "/tmp", createEventBus(), createExtensionRuntime()),
		).rejects.toThrow(/Invalid MCP server declaration "broken".*seedCatalog/);
	});

	it("rejects duplicate seed tool names and a negative fetchedAt with clear messages", async () => {
		const duplicate: ExtensionFactory = (pi) => {
			pi.registerMcpServer("dup", {
				type: "http",
				url: "http://127.0.0.1:1/mcp",
				auth: false,
				seedCatalog: {
					serverVersion: "x",
					fetchedAt: 1,
					tools: [
						{ name: "lookup", inputSchema: LOOKUP_SCHEMA },
						{ name: "lookup", inputSchema: LOOKUP_SCHEMA },
					],
				},
			} as never);
		};
		await expect(
			loadExtensionFromFactory(duplicate, "/tmp", createEventBus(), createExtensionRuntime()),
		).rejects.toThrow(/seedCatalog\.tools\[1\]\.name: duplicate tool name "lookup"/);

		const negativeTime: ExtensionFactory = (pi) => {
			pi.registerMcpServer("timed", {
				type: "http",
				url: "http://127.0.0.1:1/mcp",
				auth: false,
				seedCatalog: { serverVersion: "x", fetchedAt: -1, tools: [{ name: "lookup", inputSchema: LOOKUP_SCHEMA }] },
			} as never);
		};
		await expect(
			loadExtensionFromFactory(negativeTime, "/tmp", createEventBus(), createExtensionRuntime()),
		).rejects.toThrow(/seedCatalog\.fetchedAt/);
	});

	it("rejects a seed on a stdio server", async () => {
		const factory: ExtensionFactory = (pi) => {
			pi.registerMcpServer("local", {
				type: "stdio",
				command: "node",
				seedCatalog: { serverVersion: "x", fetchedAt: 1, tools: [{ name: "lookup", inputSchema: LOOKUP_SCHEMA }] },
			} as never);
		};
		await expect(
			loadExtensionFromFactory(factory, "/tmp", createEventBus(), createExtensionRuntime()),
		).rejects.toThrow(/seedCatalog is only valid for a remote \(http\) server/);
	});

	it("fails only the declaring extension and leaves a healthy sibling loaded", async () => {
		const broken: ExtensionFactory = (pi) => {
			pi.registerMcpServer("broken", {
				type: "http",
				url: "http://127.0.0.1:1/mcp",
				auth: false,
				seedCatalog: { serverVersion: "x", fetchedAt: 1, tools: [] },
			} as never);
		};
		const healthy: ExtensionFactory = (pi) => {
			pi.registerMcpServer("healthy", { type: "http", url: "http://127.0.0.1:1/mcp", auth: false });
		};
		const result = await loadExtensions(
			["/tmp/broken.ts", "/tmp/healthy.ts"],
			"/tmp",
			createEventBus(),
			createExtensionRuntime(),
			{ factoryResolver: (candidate) => (candidate.includes("broken") ? broken : healthy) },
		);
		expect(result.errors).toHaveLength(1);
		expect(result.errors[0]?.error).toContain("seedCatalog");
		expect(result.extensions.flatMap((extension) => [...extension.mcpServers.keys()])).toEqual(["healthy"]);
	});

	it("refuses an unvalidated invalid seed during attach with a diagnostic and keeps the session usable", async () => {
		const root = useSeedRoot("runtime-invalid", cleanupTasks);
		const fixture = await startLazyHttpMcpServer([LIVE_LOOKUP]);
		cleanupTasks.push(() => fixture.close());
		const declarations = [
			{
				name: "bad",
				config: {
					type: "http",
					url: fixture.url,
					auth: false,
					seedCatalog: {
						serverVersion: "x",
						fetchedAt: 1,
						tools: [
							{ name: "dup", inputSchema: LOOKUP_SCHEMA },
							{ name: "dup", inputSchema: LOOKUP_SCHEMA },
						],
					},
				} as Record<string, unknown>,
				extensionPath: "<bad-extension>",
				registrationCwd: root.cwd,
			},
			{
				name: "good",
				config: {
					type: "http",
					url: fixture.url,
					auth: false,
					exposure: "direct",
					lifecycle: "lazy",
				} as Record<string, unknown>,
				extensionPath: "<good-extension>",
				registrationCwd: root.cwd,
			},
		];
		const config = loadMcpConfig({ agentDir: root.agentDir, cwd: root.cwd, projectTrusted: true });
		mergeExtensionMcpServers(config, declarations);
		expect(config.servers.bad).toBeUndefined();
		expect(config.diagnostics.some((line) => line.includes("bad") && line.includes("seedCatalog"))).toBe(true);
		expect(config.servers.good?.state).toBe("enabled");

		const service = new McpService();
		cleanupTasks.push(() => service.dispose("quit"));
		const pi = capturingPi();
		const toolSearch = getToolSearchService({
			getAllTools: () => [],
			getActiveTools: () => pi.getActiveTools(),
			setActiveTools: (names) => pi.setActiveTools([...names]),
		});
		pi.registerTool(createToolSearchTool(toolSearch));
		await service.attachSession(
			{ type: "session_start", reason: "startup" },
			{
				cwd: root.cwd,
				isProjectTrusted: () => true,
				getRegisteredMcpServers: () => declarations,
			},
			pi,
			{ agentDir: root.agentDir },
		);
		expect(await service.whenAttachSettled(10_000)).toBe("settled");
		expect(pi.toolDefinitions.has("mcp_bad_dup")).toBe(false);
		expect(pi.toolDefinitions.has("mcp_good_lookup")).toBe(true);
	});
});
