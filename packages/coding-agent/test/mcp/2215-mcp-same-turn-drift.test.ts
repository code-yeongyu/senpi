import { readMcpCatalogCache } from "../../src/core/extensions/builtin/mcp/catalog-cache.ts";
import { resetMcpServiceForTests } from "../../src/core/extensions/builtin/mcp/service.ts";
import { ENV_AGENT_DIR } from "../../src/config.ts";
import { fauxAssistantMessage, fauxToolCall, getCurrentTools } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanupRoots } from "./fixtures/service-lifecycle.ts";
import {
	DAY_MS,
	LOOKUP_SCHEMA,
	SEED_LOOKUP,
	startSeededHarness,
	toolResultTexts,
	type SeedDeclaration,
	type SeedToolDeclaration,
} from "./fixtures/seed-catalog-harness.ts";
import type { LazyFixtureTool } from "./fixtures/lazy-http-server.ts";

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

function seed(tools: readonly SeedToolDeclaration[]): SeedDeclaration {
	return { serverVersion: "fixture@1", fetchedAt: Date.now() - DAY_MS, tools };
}

function toolJson(tools: readonly { readonly name: string }[], name: string): string | undefined {
	const found = tools.find((tool) => tool.name === name);
	return found === undefined ? undefined : JSON.stringify(found);
}

describe("2215 same-turn recovery on tool list drift", () => {
	it("recovers in the same turn when the called tool was renamed", async () => {
		const live: LazyFixtureTool[] = [
			{ name: "lookup_v2", description: SEED_LOOKUP.description, inputSchema: LOOKUP_SCHEMA },
		];
		const { root, fixture, harness } = await startSeededHarness("drift-renamed", seed([SEED_LOOKUP]), {
			cleanupTasks,
			tools: live,
		});
		let firstTools: string[] = [];
		let secondTools: string[] = [];
		harness.setResponses([
			(context) => {
				firstTools = getCurrentTools(context.messages).map((tool) => tool.name);
				return fauxAssistantMessage(fauxToolCall("mcp_fx_lookup", { value: "x" }), { stopReason: "toolUse" });
			},
			(context) => {
				secondTools = getCurrentTools(context.messages).map((tool) => tool.name);
				return fauxAssistantMessage(fauxToolCall("mcp_fx_lookup_v2", { value: "x" }), { stopReason: "toolUse" });
			},
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("look up x");

		expect(firstTools).toContain("mcp_fx_lookup");
		expect(firstTools).not.toContain("mcp_fx_lookup_v2");
		expect(secondTools).toContain("mcp_fx_lookup_v2");
		expect(secondTools).not.toContain("mcp_fx_lookup");
		const refusal = toolResultTexts(harness, "mcp_fx_lookup");
		expect(refusal).toHaveLength(1);
		expect(refusal[0]).toContain("renamed");
		expect(refusal[0]).toContain("mcp_fx_lookup_v2");
		const success = toolResultTexts(harness, "mcp_fx_lookup_v2");
		expect(success).toHaveLength(1);
		expect(success[0]).toContain("lazy lookup_v2");
		expect(fixture.count("initialize")).toBe(1);
		expect(fixture.calls.map((call) => call.name)).toEqual(["lookup_v2"]);
		const cache = await readMcpCatalogCache(root.agentDir);
		expect(cache.servers.fx?.tools.map((tool) => tool.name)).toEqual(["lookup_v2"]);
	});

	it("recovers in the same turn when the called tool was removed", async () => {
		const keep: SeedToolDeclaration = {
			name: "keep",
			description: "Keep a fixture value",
			inputSchema: LOOKUP_SCHEMA,
		};
		const live: LazyFixtureTool[] = [{ name: "keep", description: keep.description, inputSchema: LOOKUP_SCHEMA }];
		const { fixture, harness } = await startSeededHarness("drift-removed", seed([SEED_LOOKUP, keep]), {
			cleanupTasks,
			tools: live,
		});
		let secondTools: string[] = [];
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("mcp_fx_lookup", { value: "x" }), { stopReason: "toolUse" }),
			(context) => {
				secondTools = getCurrentTools(context.messages).map((tool) => tool.name);
				return fauxAssistantMessage(fauxToolCall("mcp_fx_keep", { value: "y" }), { stopReason: "toolUse" });
			},
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("call lookup");
		expect(secondTools).toContain("mcp_fx_keep");
		expect(secondTools).not.toContain("mcp_fx_lookup");
		const refusal = toolResultTexts(harness, "mcp_fx_lookup");
		expect(refusal).toHaveLength(1);
		expect(refusal[0]).toContain("no longer available");
		expect(refusal[0]).toContain("mcp_fx_keep");
		const success = toolResultTexts(harness, "mcp_fx_keep");
		expect(success).toHaveLength(1);
		expect(success[0]).toContain("lazy keep");
		expect(fixture.count("initialize")).toBe(1);
		expect(fixture.calls.map((call) => call.name)).toEqual(["keep"]);
	});

	it("recovers in the same turn when the called tool's input schema changed", async () => {
		const changedSchema = {
			type: "object",
			properties: {
				value: { type: "string" },
				mode: { type: "string", enum: ["alpha", "beta"] },
			},
			required: ["value"],
		};
		const live: LazyFixtureTool[] = [
			{ name: "lookup", description: SEED_LOOKUP.description, inputSchema: changedSchema },
		];
		const { fixture, harness } = await startSeededHarness("drift-schema", seed([SEED_LOOKUP]), {
			cleanupTasks,
			tools: live,
		});
		let firstJson: string | undefined;
		let secondJson: string | undefined;
		harness.setResponses([
			(context) => {
				firstJson = toolJson(getCurrentTools(context.messages), "mcp_fx_lookup");
				return fauxAssistantMessage(fauxToolCall("mcp_fx_lookup", { value: "x" }), { stopReason: "toolUse" });
			},
			(context) => {
				secondJson = toolJson(getCurrentTools(context.messages), "mcp_fx_lookup");
				return fauxAssistantMessage(fauxToolCall("mcp_fx_lookup", { value: "x", mode: "beta" }), {
					stopReason: "toolUse",
				});
			},
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("call lookup with value");
		expect(firstJson).toBeDefined();
		expect(secondJson).toBeDefined();
		expect(firstJson).not.toBe(secondJson);
		expect(secondJson).toContain("mode");
		const results = toolResultTexts(harness, "mcp_fx_lookup");
		expect(results).toHaveLength(2);
		expect(results[0]).toContain("schema");
		expect(results[0]).toContain("mcp_fx_lookup");
		expect(results[1]).toContain("lazy lookup");
		expect(fixture.count("initialize")).toBe(1);
		expect(fixture.calls).toHaveLength(1);
		expect(fixture.calls[0]?.arguments).toEqual({ value: "x", mode: "beta" });
	});

	it("lets the call through and saves the list when only other tools changed", async () => {
		const extra: SeedToolDeclaration = { name: "extra", description: "Old extra tool", inputSchema: LOOKUP_SCHEMA };
		const live: LazyFixtureTool[] = [
			{ name: "lookup", description: SEED_LOOKUP.description, inputSchema: LOOKUP_SCHEMA },
			{ name: "other", description: "New other tool", inputSchema: LOOKUP_SCHEMA },
		];
		const { root, fixture, harness } = await startSeededHarness("drift-other", seed([SEED_LOOKUP, extra]), {
			cleanupTasks,
			tools: live,
		});
		let secondTools: string[] = [];
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("mcp_fx_lookup", { value: "x" }), { stopReason: "toolUse" }),
			(context) => {
				secondTools = getCurrentTools(context.messages).map((tool) => tool.name);
				return fauxAssistantMessage("done");
			},
		]);
		await harness.session.prompt("call lookup");
		const results = toolResultTexts(harness, "mcp_fx_lookup");
		expect(results).toHaveLength(1);
		expect(results[0]).toContain("lazy lookup");
		expect(secondTools).toContain("mcp_fx_other");
		expect(secondTools).not.toContain("mcp_fx_extra");
		expect(fixture.count("initialize")).toBe(1);
		expect(fixture.calls.map((call) => call.name)).toEqual(["lookup"]);
		const cache = await readMcpCatalogCache(root.agentDir);
		expect(cache.servers.fx?.tools.map((tool) => tool.name)).toEqual(["lookup", "other"]);
	});
});
