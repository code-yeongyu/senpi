import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import toolSearchExtension from "../src/core/extensions/builtin/tool-search/index.ts";
import {
	getToolSearchServiceForExtension,
	resetToolSearchServiceForTests,
} from "../src/core/extensions/builtin/tool-search/service.ts";
import { StaleExtensionContextError } from "../src/core/extensions/stale-context-error.ts";
import type { ExtensionAPI, ToolDefinition, ToolSearchCatalogEntry } from "../src/index.ts";
import { createHarness, type Harness } from "./suite/harness.ts";
import { createTestExtensionsResult, createTestResourceLoader } from "./utilities.ts";

function deferredTool(name: string, group: string): ToolDefinition {
	return {
		name,
		label: name,
		description: `${name} looks up notes`,
		exposure: "search",
		searchGroup: group,
		parameters: Type.Object({}),
		execute: async () => ({ content: [{ type: "text" as const, text: "ok" }], details: {} }),
	};
}

const open: Harness[] = [];
afterEach(() => {
	for (const harness of open.splice(0)) harness.cleanup();
	resetToolSearchServiceForTests();
});

describe("ExtensionAPI.getToolSearchCatalog (#9784)", () => {
	it("returns [] when the built-in tool-search extension is not loaded", async () => {
		let consumerPi: ExtensionAPI | undefined;
		const extensionsResult = await createTestExtensionsResult([
			{
				path: "/extensions/consumer.ts",
				factory: (pi) => {
					consumerPi = pi;
				},
			},
		]);
		const harness = await createHarness({ resourceLoader: createTestResourceLoader({ extensionsResult }) });
		open.push(harness);
		if (consumerPi === undefined) throw new Error("consumer extension did not load");
		expect(consumerPi.getToolSearchCatalog()).toEqual([]);
	});

	it("returns [] pre-bind and stays side-effect-free (does not register tool_search or mutate active tools)", async () => {
		let consumerPi: ExtensionAPI | undefined;
		let preBindCatalog: readonly ToolSearchCatalogEntry[] | undefined;
		const extensionsResult = await createTestExtensionsResult([
			{
				path: "<builtin:tool-search>",
				factory: (pi) => toolSearchExtension(pi),
			},
			{
				path: "/extensions/consumer.ts",
				factory: (pi) => {
					consumerPi = pi;
					pi.registerTool(deferredTool("notes_search", "notes"));
					// During load (pre-bindCore), getAllTools() throws; getToolSearchCatalog() must return [] safely.
					preBindCatalog = pi.getToolSearchCatalog();
				},
			},
		]);
		expect(preBindCatalog).toEqual([]);

		const harness = await createHarness({ resourceLoader: createTestResourceLoader({ extensionsResult }) });
		open.push(harness);
		if (consumerPi === undefined) throw new Error("consumer extension did not load");

		const activeBefore = [...consumerPi.getActiveTools()];
		const hadToolSearchBefore = consumerPi.getAllTools().some((tool) => tool.name === "tool_search");
		const catalog = consumerPi.getToolSearchCatalog();
		expect(catalog.map((entry) => entry.name)).toContain("notes_search");
		expect(consumerPi.getActiveTools()).toEqual(activeBefore);
		expect(consumerPi.getAllTools().some((tool) => tool.name === "tool_search")).toBe(hadToolSearchBefore);
	});

	it("exposes defensive read-only MCP and extension snapshots and rejects stale contexts", async () => {
		let toolSearchPi: ExtensionAPI | undefined;
		let consumerPi: ExtensionAPI | undefined;
		const extensionsResult = await createTestExtensionsResult([
			{
				path: "<builtin:tool-search>",
				factory: (pi) => {
					toolSearchPi = pi;
					return toolSearchExtension(pi);
				},
			},
			{
				path: "/extensions/consumer.ts",
				factory: (pi) => {
					consumerPi = pi;
					pi.registerTool(deferredTool("notes_search", "notes"));
				},
			},
		]);
		const harness = await createHarness({ resourceLoader: createTestResourceLoader({ extensionsResult }) });
		open.push(harness);
		if (toolSearchPi === undefined || consumerPi === undefined) {
			throw new Error("extensions did not load");
		}
		const service = getToolSearchServiceForExtension(toolSearchPi);
		if (service === undefined) throw new Error("tool-search service was not registered");

		service.feed(
			"mcp",
			[
				{
					name: "mcp_github_search_issues",
					label: "github/search_issues",
					aliases: ["search issues"],
					description: "Search GitHub issues",
					searchText: "github issues",
					keywords: ["issues"],
					source: "mcp",
					group: "github",
					ownerLabel: "github",
					registrationId: "reg-1",
				},
			],
			{ activate: () => {} },
		);

		const catalog = consumerPi.getToolSearchCatalog();
		expect(catalog).toHaveLength(2);

		const mcpEntry = catalog.find((entry) => entry.name === "mcp_github_search_issues");
		const extEntry = catalog.find((entry) => entry.name === "notes_search");
		expect(mcpEntry).toEqual({
			name: "mcp_github_search_issues",
			label: "github/search_issues",
			source: "mcp",
			group: "github",
			ownerLabel: "github",
			aliases: ["search issues"],
			description: "Search GitHub issues",
		} satisfies ToolSearchCatalogEntry);
		expect(extEntry).toMatchObject({
			name: "notes_search",
			label: "notes_search",
			source: "extension",
			group: "notes",
		});
		expect(mcpEntry).not.toHaveProperty("registrationId");
		expect(mcpEntry).not.toHaveProperty("keywords");
		expect(mcpEntry).not.toHaveProperty("searchText");

		// Mutating returned snapshot objects and alias arrays must not affect internal catalog state.
		(catalog as ToolSearchCatalogEntry[]).pop();
		if (mcpEntry !== undefined) {
			(mcpEntry.aliases as string[]).push("tampered");
			(mcpEntry as { group: string }).group = "tampered";
		}
		const fresh = consumerPi.getToolSearchCatalog();
		expect(fresh).toHaveLength(2);
		expect(fresh.find((entry) => entry.name === "mcp_github_search_issues")).toEqual({
			name: "mcp_github_search_issues",
			label: "github/search_issues",
			source: "mcp",
			group: "github",
			ownerLabel: "github",
			aliases: ["search issues"],
			description: "Search GitHub issues",
		});

		// Disposing the service returns [] rather than leaking a disposed error to callers.
		service.dispose("test-session", "shutdown");
		expect(consumerPi.getToolSearchCatalog()).toEqual([]);

		// Stale extension contexts are rejected via assertActive().
		extensionsResult.runtime.invalidate("Extension runtime invalidated");
		expect(() => consumerPi?.getToolSearchCatalog()).toThrow(StaleExtensionContextError);
	});
});
