import { getToolSearchService } from "../../src/core/extensions/builtin/tool-search/service.ts";
import { createToolSearchTool } from "../../src/core/extensions/builtin/tool-search/tool.ts";
import { McpService, resetMcpServiceForTests } from "../../src/core/extensions/builtin/mcp/service.ts";
import type { McpServerDeclaration } from "../../src/core/extensions/builtin/mcp/config-schema.ts";
import { ENV_AGENT_DIR } from "../../src/config.ts";
import type { ExtensionAPI, ExtensionFactory, ExtensionToolContext } from "../../src/core/extensions/types.ts";
import { fauxAssistantMessage, fauxToolCall, getCurrentTools } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { capturingPi, registeredTool, testContext, textContent, type CapturingPi } from "./fixtures/register-call.ts";
import { cleanupRoots, type TestRoot } from "./fixtures/service-lifecycle.ts";
import { startLazyHttpMcpServer, type LazyFixtureTool } from "./fixtures/lazy-http-server.ts";
import { MrtrScript, startMrtrServer } from "./fixtures/mrtr-2026-server.ts";
import {
	DAY_MS,
	LIVE_LOOKUP,
	LOOKUP_SCHEMA,
	SEED_LOOKUP,
	seededDeclaration,
	startSeededHarness,
	startSeededHarnessWithDeclaration,
	toolResultTexts,
	useSeedRoot,
	type SeedDeclaration,
	type SeedToolDeclaration,
} from "./fixtures/seed-catalog-harness.ts";

const cleanupTasks: Array<() => Promise<void>> = [];
const originalAgentDir = process.env[ENV_AGENT_DIR];

const SEED_OTHER: SeedToolDeclaration = {
	name: "other",
	description: "Other widget catalog",
	inputSchema: LOOKUP_SCHEMA,
};
const LIVE_OTHER: LazyFixtureTool = {
	name: "other",
	description: SEED_OTHER.description,
	inputSchema: LOOKUP_SCHEMA,
};
const LIVE_LOOKUP_V2: LazyFixtureTool = {
	name: "lookup_v2",
	description: SEED_LOOKUP.description,
	inputSchema: LOOKUP_SCHEMA,
};
const CHANGED_LOOKUP_SCHEMA = {
	type: "object",
	properties: {
		value: { type: "string" },
		mode: { type: "string", enum: ["alpha", "beta"] },
	},
	required: ["value"],
};
const LIVE_LOOKUP_CHANGED: LazyFixtureTool = {
	name: "lookup",
	description: SEED_LOOKUP.description,
	inputSchema: CHANGED_LOOKUP_SCHEMA,
};

interface DeclarationEntry {
	readonly name: string;
	readonly config: Record<string, unknown>;
	readonly extensionPath: string;
	readonly registrationCwd: string;
}

beforeEach(() => {
	resetMcpServiceForTests();
});

afterEach(async () => {
	await cleanupRoots(cleanupTasks);
	resetMcpServiceForTests();
	if (originalAgentDir === undefined) delete process.env[ENV_AGENT_DIR];
	else process.env[ENV_AGENT_DIR] = originalAgentDir;
});

function seed(tools: readonly SeedToolDeclaration[], fetchedAt = Date.now() - DAY_MS): SeedDeclaration {
	return { serverVersion: "fixture@1", fetchedAt, tools };
}

function declarationEntry(
	root: TestRoot,
	declaration: McpServerDeclaration,
	extensionPath = "<test-extension>",
): DeclarationEntry {
	return {
		name: "fx",
		config: declaration as unknown as Record<string, unknown>,
		extensionPath,
		registrationCwd: root.cwd,
	};
}

function capturingWithToolSearch(): CapturingPi {
	const pi = capturingPi();
	const toolSearch = getToolSearchService({
		getAllTools: () => [],
		getActiveTools: () => pi.getActiveTools(),
		setActiveTools: (names) => pi.setActiveTools([...names]),
	});
	pi.registerTool(createToolSearchTool(toolSearch));
	return pi;
}

async function attachCapturing(
	service: McpService,
	root: TestRoot,
	pi: CapturingPi,
	declarations: readonly DeclarationEntry[],
	reason: "startup" | "reload" = "startup",
): Promise<void> {
	await service.attachSession(
		{ type: "session_start", reason },
		{
			cwd: root.cwd,
			isProjectTrusted: () => true,
			getRegisteredMcpServers: () => declarations,
		},
		pi,
		{ agentDir: root.agentDir },
	);
	if ((await service.whenAttachSettled(10_000)) !== "settled") throw new Error("MCP attach did not settle");
}

async function callCapturingTool(pi: CapturingPi, name: string, args: Record<string, unknown> = {}): Promise<string> {
	const tool = registeredTool(pi, name);
	const result = await tool.execute("tc-" + name, args, undefined, undefined, testContext() as ExtensionToolContext);
	return textContent(result);
}

function toolJson(tools: readonly { readonly name: string }[], name: string): string | undefined {
	const found = tools.find((tool) => tool.name === name);
	return found === undefined ? undefined : JSON.stringify(found);
}

function mcpTools(tools: readonly { readonly name: string }[]): string[] {
	return tools.map((tool) => tool.name).filter((name) => name.startsWith("mcp_") || name === "tool_search");
}

function refusalMessage(text: string): string {
	return (JSON.parse(text) as { error: { message: string } }).error.message;
}

describe("9684 review 1: modern protocol and undefined schema keys", () => {
	it("lets an unchanged first call through on a modern connection and ignores undefined schema keys", async () => {
		const script = new MrtrScript([]);
		const modernSchema = { type: "object", properties: { value: { type: "string" } } };
		script.tools = [{ name: "lookup", description: SEED_LOOKUP.description, inputSchema: modernSchema }];
		const server = await startMrtrServer(script);
		cleanupTasks.push(server.close);
		const root = useSeedRoot("modern-unchanged", cleanupTasks);
		const declaration = seededDeclaration(server.url, {
			serverVersion: "modern@1",
			fetchedAt: Date.now() - DAY_MS,
			tools: [
				{
					name: "lookup",
					description: SEED_LOOKUP.description,
					inputSchema: { ...modernSchema, required: undefined },
				},
			],
		});
		const { harness } = await startSeededHarnessWithDeclaration(root, declaration, { cleanupTasks });
		expect(script.methodLog).toEqual([]);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("mcp_fx_lookup", { value: "modern" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("call lookup");
		const results = toolResultTexts(harness, "mcp_fx_lookup");
		expect(results).toHaveLength(1);
		expect(results[0]).toContain("final tool");
		expect(results[0]).not.toContain("schema_changed");
		expect(script.methodLog).toContain("tools/list");
		expect(script.methodLog).not.toContain("initialize");
	});

	it("recognises a renamed tool on a modern connection", async () => {
		const script = new MrtrScript([]);
		script.tools = [{ name: "lookup_v2", description: SEED_LOOKUP.description, inputSchema: LOOKUP_SCHEMA }];
		const server = await startMrtrServer(script);
		cleanupTasks.push(server.close);
		const root = useSeedRoot("modern-renamed", cleanupTasks);
		const declaration = seededDeclaration(server.url, seed([SEED_LOOKUP]));
		const { harness } = await startSeededHarnessWithDeclaration(root, declaration, { cleanupTasks });
		let secondTools: string[] = [];
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("mcp_fx_lookup", { value: "x" }), { stopReason: "toolUse" }),
			(context) => {
				secondTools = getCurrentTools(context.messages).map((tool) => tool.name);
				return fauxAssistantMessage(fauxToolCall("mcp_fx_lookup_v2", { value: "x" }), { stopReason: "toolUse" });
			},
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("look up x");
		const refusal = toolResultTexts(harness, "mcp_fx_lookup");
		expect(refusal).toHaveLength(1);
		expect(refusal[0]).toContain("renamed");
		expect(refusal[0]).toContain("mcp_fx_lookup_v2");
		expect(secondTools).toContain("mcp_fx_lookup_v2");
		expect(toolResultTexts(harness, "mcp_fx_lookup_v2").at(-1)).toContain("final tool");
		const calledNames = script.requests
			.filter((request) => request.method === "tools/call")
			.map((request) => request.params?.name);
		expect(calledNames).toEqual(["lookup_v2"]);
	});
});

describe("9684 review 1: sibling calls and shared connections", () => {
	it("keeps the exact rename error when a sibling call in the same assistant message refreshed first", async () => {
		const { fixture, harness } = await startSeededHarness("sibling-rename", seed([SEED_LOOKUP, SEED_OTHER]), {
			cleanupTasks,
			tools: [LIVE_LOOKUP_V2, LIVE_OTHER],
		});
		// The second call in the message starts only after the first has refreshed the list.
		harness.agent.toolExecution = "sequential";
		let secondTools: string[] = [];
		harness.setResponses([
			fauxAssistantMessage(
				[fauxToolCall("mcp_fx_other", { value: "ok" }), fauxToolCall("mcp_fx_lookup", { value: "x" })],
				{ stopReason: "toolUse" },
			),
			(context) => {
				secondTools = getCurrentTools(context.messages).map((tool) => tool.name);
				return fauxAssistantMessage(fauxToolCall("mcp_fx_lookup_v2", { value: "x" }), { stopReason: "toolUse" });
			},
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("call both");
		expect(toolResultTexts(harness, "mcp_fx_other").at(-1)).toContain("lazy other");
		const refusal = toolResultTexts(harness, "mcp_fx_lookup");
		expect(refusal).toHaveLength(1);
		expect(refusal[0]).toContain("renamed");
		expect(refusal[0]).toContain("mcp_fx_lookup_v2");
		expect(secondTools).toContain("mcp_fx_lookup_v2");
		expect(toolResultTexts(harness, "mcp_fx_lookup_v2").at(-1)).toContain("lazy lookup_v2");
		expect(fixture.count("initialize")).toBe(1);
		expect(fixture.calls.map((call) => call.name)).toEqual(["other", "lookup_v2"]);
	});

	it("refuses a new optional schema field when a sibling call refreshed first", async () => {
		const { fixture, harness } = await startSeededHarness("sibling-schema", seed([SEED_LOOKUP, SEED_OTHER]), {
			cleanupTasks,
			tools: [LIVE_LOOKUP_CHANGED, LIVE_OTHER],
		});
		harness.agent.toolExecution = "sequential";
		let secondJson: string | undefined;
		harness.setResponses([
			fauxAssistantMessage(
				[fauxToolCall("mcp_fx_other", { value: "ok" }), fauxToolCall("mcp_fx_lookup", { value: "x" })],
				{ stopReason: "toolUse" },
			),
			(context) => {
				secondJson = toolJson(getCurrentTools(context.messages), "mcp_fx_lookup");
				return fauxAssistantMessage(fauxToolCall("mcp_fx_lookup", { value: "x", mode: "beta" }), {
					stopReason: "toolUse",
				});
			},
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("call both");
		expect(secondJson).toContain("mode");
		const results = toolResultTexts(harness, "mcp_fx_lookup");
		expect(results).toHaveLength(2);
		expect(results[0]).toContain("schema");
		expect(results[1]).toContain("lazy lookup");
		expect(fixture.count("initialize")).toBe(1);
		const lookupCalls = fixture.calls.filter((call) => call.name === "lookup");
		expect(lookupCalls).toHaveLength(1);
		expect(lookupCalls[0]?.arguments).toEqual({ value: "x", mode: "beta" });
	});

	it("applies the offer-based strict rule when another session refreshed the shared connection first", async () => {
		const root = useSeedRoot("shared-first", cleanupTasks);
		const fixture = await startLazyHttpMcpServer([LIVE_LOOKUP_V2]);
		cleanupTasks.push(() => fixture.close());
		const declaration = seededDeclaration(fixture.url, seed([SEED_LOOKUP]));
		const declarations = [declarationEntry(root, declaration)];
		const service = new McpService({ servesManySessions: true });
		cleanupTasks.push(() => service.dispose("quit"));
		const piA = capturingWithToolSearch();
		const piB = capturingWithToolSearch();
		await attachCapturing(service, root, piA, declarations);
		await attachCapturing(service, root, piB, declarations);
		expect(fixture.httpRequestCount()).toBe(0);
		const resultA = await callCapturingTool(piA, "mcp_fx_lookup", { value: "a" });
		expect(resultA).toContain("renamed");
		expect(resultA).toContain("mcp_fx_lookup_v2");
		expect(fixture.count("initialize")).toBe(1);
		const resultB = await callCapturingTool(piB, "mcp_fx_lookup", { value: "b" });
		expect(resultB).toContain("renamed");
		expect(resultB).toContain("mcp_fx_lookup_v2");
		expect(fixture.count("initialize")).toBe(1);
		expect(piB.toolDefinitions.has("mcp_fx_lookup_v2")).toBe(true);
	});

	it("keeps today's reconciliation for a confirmed offer after a list_changed notification", async () => {
		const gate: { armed: boolean; run?: () => Promise<void> } = { armed: false };
		const gateFactory: ExtensionFactory = (pi) => {
			pi.on("tool_call", async (event) => {
				if (event.toolName === "mcp_fx_lookup" && gate.armed && gate.run !== undefined) await gate.run();
			});
		};
		const { fixture, service, harness } = await startSeededHarness("list-changed", seed([SEED_LOOKUP]), {
			cleanupTasks,
			tools: [{ name: "lookup", description: SEED_LOOKUP.description, inputSchema: LOOKUP_SCHEMA }],
			extraFactories: [gateFactory],
		});
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("mcp_fx_lookup", { value: "warm" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("warm the live list");
		expect(toolResultTexts(harness, "mcp_fx_lookup").at(-1)).toContain("lazy lookup");
		gate.armed = true;
		gate.run = async () => {
			fixture.setTools([
				{ name: "lookup", description: SEED_LOOKUP.description, inputSchema: CHANGED_LOOKUP_SCHEMA },
			]);
			const updated = new Promise<void>((resolve, reject) => {
				const timeout = setTimeout(() => {
					off();
					reject(new Error("list_changed refresh did not re-register"));
				}, 5000);
				const off = service.onMcpRegistrationChanged(() => {
					const parameters = JSON.stringify(
						harness.getExtensionRunner().getToolDefinition("mcp_fx_lookup")?.parameters ?? {},
					);
					if (!parameters.includes("mode")) return;
					clearTimeout(timeout);
					off();
					resolve();
				});
			});
			await fixture.notifyToolsChanged();
			await updated;
		};
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("mcp_fx_lookup", { value: "after" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("call after list_changed");
		const results = toolResultTexts(harness, "mcp_fx_lookup");
		expect(results).toHaveLength(2);
		expect(results[1]).toContain("lazy lookup");
		expect(results[1]).not.toContain("schema_changed");
		expect(fixture.calls.find((call) => call.arguments.value === "after")).toBeDefined();
	});
});

describe("9684 review 2: a tool list that cannot be read", () => {
	for (const exposure of ["direct", "search"] as const) {
		it(`says the list could not be read, not that the tool is gone, and recovers on the next call (${exposure})`, async () => {
			const { fixture, harness } = await startSeededHarness(`list-unread-${exposure}`, seed([SEED_LOOKUP]), {
				cleanupTasks,
				tools: [LIVE_LOOKUP],
				exposure,
				withToolSearch: exposure === "search",
			});
			fixture.failToolsList(true);
			harness.setResponses([
				fauxAssistantMessage(fauxToolCall("mcp_fx_lookup", { value: "first" }), { stopReason: "toolUse" }),
				() => {
					fixture.failToolsList(false);
					return fauxAssistantMessage(fauxToolCall("mcp_fx_lookup", { value: "second" }), {
						stopReason: "toolUse",
					});
				},
				fauxAssistantMessage("done"),
			]);
			await harness.session.prompt("look up twice");
			const results = toolResultTexts(harness, "mcp_fx_lookup");
			expect(results).toHaveLength(2);
			const message = refusalMessage(results[0] ?? "");
			expect(message).toContain("could not be read");
			expect(message).not.toContain("renamed");
			expect(message).not.toContain("Available");
			expect(results[1]).toContain("lazy lookup");
			expect(fixture.calls.map((call) => call.arguments.value)).toEqual(["second"]);
		});
	}
});

describe("9684 review 1: search mode recovery", () => {
	it("activates the renamed tool so the next step in the same turn can call it", async () => {
		const { fixture, harness } = await startSeededHarness("search-rename", seed([SEED_LOOKUP, SEED_OTHER]), {
			cleanupTasks,
			tools: [LIVE_LOOKUP_V2, LIVE_OTHER],
			exposure: "search",
			withToolSearch: true,
		});
		let step1Tools: string[] = [];
		let step3Tools: string[] = [];
		harness.setResponses([
			(context) => {
				step1Tools = mcpTools(getCurrentTools(context.messages));
				return fauxAssistantMessage(fauxToolCall("tool_search", { query: "lookup" }), { stopReason: "toolUse" });
			},
			() => fauxAssistantMessage(fauxToolCall("mcp_fx_lookup", { value: "x" }), { stopReason: "toolUse" }),
			(context) => {
				step3Tools = mcpTools(getCurrentTools(context.messages));
				return fauxAssistantMessage(fauxToolCall("mcp_fx_lookup_v2", { value: "x" }), { stopReason: "toolUse" });
			},
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("find lookup and call it");
		expect(step1Tools).toEqual(["tool_search"]);
		expect(harness.session.getActiveToolNames()).not.toContain("mcp_fx_lookup");
		const refusal = toolResultTexts(harness, "mcp_fx_lookup");
		expect(refusal).toHaveLength(1);
		const message = refusalMessage(refusal[0] ?? "");
		expect(message).toContain("renamed");
		expect(message).toContain("mcp_fx_lookup_v2");
		expect(message).toContain('Call "mcp_fx_lookup_v2" in this turn');
		expect(message).toContain("mcp_fx_other (inactive; search first with tool_search)");
		expect(step3Tools).toContain("mcp_fx_lookup_v2");
		expect(step3Tools).not.toContain("mcp_fx_other");
		expect(step3Tools).not.toContain("mcp_fx_lookup");
		expect(toolResultTexts(harness, "mcp_fx_lookup_v2")).toHaveLength(1);
		expect(toolResultTexts(harness, "mcp_fx_lookup_v2")[0]).toContain("lazy lookup_v2");
		expect(fixture.count("initialize")).toBe(1);
		expect(fixture.calls.map((call) => call.name)).toEqual(["lookup_v2"]);
	});

	it("keeps a schema-changed called tool callable in the same turn in search mode", async () => {
		const { fixture, harness } = await startSeededHarness("search-schema", seed([SEED_LOOKUP]), {
			cleanupTasks,
			tools: [LIVE_LOOKUP_CHANGED],
			exposure: "search",
			withToolSearch: true,
		});
		let step3Json: string | undefined;
		let step3Tools: string[] = [];
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("tool_search", { query: "lookup" }), { stopReason: "toolUse" }),
			() => fauxAssistantMessage(fauxToolCall("mcp_fx_lookup", { value: "x" }), { stopReason: "toolUse" }),
			(context) => {
				step3Tools = mcpTools(getCurrentTools(context.messages));
				step3Json = toolJson(getCurrentTools(context.messages), "mcp_fx_lookup");
				return fauxAssistantMessage(fauxToolCall("mcp_fx_lookup", { value: "x", mode: "beta" }), {
					stopReason: "toolUse",
				});
			},
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("find lookup and call it with the new schema");
		expect(step3Json).toContain("mode");
		expect(step3Tools).toContain("mcp_fx_lookup");
		const results = toolResultTexts(harness, "mcp_fx_lookup");
		expect(results).toHaveLength(2);
		expect(results[0]).toContain("schema");
		expect(results[1]).toContain("lazy lookup");
		expect(fixture.count("initialize")).toBe(1);
		expect(fixture.calls).toHaveLength(1);
		expect(fixture.calls[0]?.arguments).toEqual({ value: "x", mode: "beta" });
	});

	it("does not claim inactive tools are callable now in the removed error, and lets the model search then call", async () => {
		const keep = SEED_OTHER;
		const liveKeep: LazyFixtureTool = { name: "other", description: keep.description, inputSchema: LOOKUP_SCHEMA };
		const { fixture, harness } = await startSeededHarness("search-removed", seed([SEED_LOOKUP, keep]), {
			cleanupTasks,
			tools: [liveKeep],
			exposure: "search",
			withToolSearch: true,
		});
		let step3Tools: string[] = [];
		let step4Tools: string[] = [];
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("tool_search", { query: "lookup" }), { stopReason: "toolUse" }),
			() => fauxAssistantMessage(fauxToolCall("mcp_fx_lookup", { value: "x" }), { stopReason: "toolUse" }),
			(context) => {
				step3Tools = mcpTools(getCurrentTools(context.messages));
				return fauxAssistantMessage(fauxToolCall("tool_search", { query: "other" }), { stopReason: "toolUse" });
			},
			(context) => {
				step4Tools = mcpTools(getCurrentTools(context.messages));
				return fauxAssistantMessage(fauxToolCall("mcp_fx_other", { value: "y" }), { stopReason: "toolUse" });
			},
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("find lookup, then recover");
		const refusal = toolResultTexts(harness, "mcp_fx_lookup");
		expect(refusal).toHaveLength(1);
		const message = refusalMessage(refusal[0] ?? "");
		expect(message).toContain("no longer available");
		expect(message).toContain("mcp_fx_other (inactive; search first with tool_search)");
		expect(message).not.toContain('Call "mcp_fx_other" in this turn');
		expect(step3Tools).not.toContain("mcp_fx_other");
		expect(step4Tools).not.toContain("mcp_fx_other");
		expect(toolResultTexts(harness, "mcp_fx_other")[0]).toContain("lazy other");
		expect(fixture.count("initialize")).toBe(1);
		expect(fixture.calls.map((call) => call.name)).toEqual(["other"]);
	});
});

describe("9684 review 1: seed list after reload", () => {
	it("offers the new list after a reload with a newer seed while nothing connected", async () => {
		const root = useSeedRoot("reload-seed", cleanupTasks);
		const fixture = await startLazyHttpMcpServer([LIVE_LOOKUP_V2]);
		cleanupTasks.push(() => fixture.close());
		const declarationV1 = seededDeclaration(fixture.url, seed([SEED_LOOKUP], Date.now() - 2 * DAY_MS));
		const declarationV2 = seededDeclaration(fixture.url, seed([LIVE_LOOKUP_V2], Date.now() - DAY_MS));
		const service = new McpService();
		cleanupTasks.push(() => service.dispose("quit"));
		const pi1 = capturingWithToolSearch();
		await attachCapturing(service, root, pi1, [declarationEntry(root, declarationV1)], "startup");
		expect(pi1.toolDefinitions.has("mcp_fx_lookup")).toBe(true);
		expect(fixture.httpRequestCount()).toBe(0);
		await service.releaseSession(pi1, undefined, { sessionId: "s1", reloading: true });
		const pi2 = capturingWithToolSearch();
		await attachCapturing(service, root, pi2, [declarationEntry(root, declarationV2)], "reload");
		expect(pi2.toolDefinitions.has("mcp_fx_lookup_v2")).toBe(true);
		expect(pi2.toolDefinitions.has("mcp_fx_lookup")).toBe(false);
		expect(fixture.httpRequestCount()).toBe(0);
		const result = await callCapturingTool(pi2, "mcp_fx_lookup_v2", { value: "reloaded" });
		expect(result).toContain("lazy lookup_v2");
		expect(fixture.count("initialize")).toBe(1);
	});

	it("leaves a connected entry's live catalog alone on reload", async () => {
		const root = useSeedRoot("reload-connected", cleanupTasks);
		const fixture = await startLazyHttpMcpServer([LIVE_LOOKUP_V2]);
		cleanupTasks.push(() => fixture.close());
		const declarationV1 = seededDeclaration(fixture.url, seed([SEED_LOOKUP], Date.now() - 2 * DAY_MS));
		const declarationV2 = seededDeclaration(fixture.url, seed([SEED_LOOKUP], Date.now() - DAY_MS));
		const service = new McpService();
		cleanupTasks.push(() => service.dispose("quit"));
		const pi1 = capturingWithToolSearch();
		await attachCapturing(service, root, pi1, [declarationEntry(root, declarationV1)], "startup");
		// Calling connects and replaces the catalog with the live list (lookup_v2); after that a reload is left alone.
		const renamed = await callCapturingTool(pi1, "mcp_fx_lookup", { value: "x" });
		expect(renamed).toContain("mcp_fx_lookup_v2");
		expect(fixture.count("initialize")).toBe(1);
		await service.releaseSession(pi1, undefined, { sessionId: "s2", reloading: true });
		const pi2 = capturingWithToolSearch();
		await attachCapturing(service, root, pi2, [declarationEntry(root, declarationV2)], "reload");
		expect(pi2.toolDefinitions.has("mcp_fx_lookup_v2")).toBe(true);
		expect(fixture.count("initialize")).toBe(1);
	});

	it("is deterministic when two extensions declare the same server with different seeds: first declaration wins", async () => {
		const secondSeed: SeedToolDeclaration = {
			name: "second_seed",
			description: "Second extension tool",
			inputSchema: LOOKUP_SCHEMA,
		};
		const fixtureUrlHolder = { url: "" };
		const secondDeclarationFactory: ExtensionFactory = (pi: ExtensionAPI) => {
			pi.registerMcpServer("fx", seededDeclaration(fixtureUrlHolder.url, seed([secondSeed])));
		};
		const root = useSeedRoot("precedence", cleanupTasks);
		const fixture = await startLazyHttpMcpServer([LIVE_LOOKUP]);
		cleanupTasks.push(() => fixture.close());
		fixtureUrlHolder.url = fixture.url;
		const declaration = seededDeclaration(fixture.url, seed([SEED_LOOKUP]));
		const { service } = await startSeededHarnessWithDeclaration(root, declaration, {
			cleanupTasks,
			extraFactories: [secondDeclarationFactory],
		});
		const registered = service
			.getTierBSearchable()
			.map((tool) => tool.name)
			.sort();
		expect(registered).toContain("mcp_fx_lookup");
		expect(registered).not.toContain("mcp_fx_second_seed");
		expect(fixture.httpRequestCount()).toBe(0);
	});
});
