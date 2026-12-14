import { expect, it, vi } from "vitest";
import { registerToolsPreservingActiveSet } from "../../src/core/extensions/builtin/mcp/active-set.ts";
import type { ExtensionAPI } from "../../src/core/extensions/types.ts";
import { createHarness } from "../suite/harness.ts";
import { tool } from "./fixtures/service-lifecycle.ts";

async function worker() {
	let owner: ExtensionAPI | undefined;
	const harness = await createHarness({
		extensionFactories: [
			(pi) => {
				owner = pi;
			},
		],
	});
	await harness.session.bindExtensions({ mode: "rpc" });
	if (!owner) throw new Error("Missing extension API");
	return { owner, harness };
}

// #8651: a worker attaching a catalog used to scan and wrap the whole registry for every tool.
it("publishes an MCP catalog with one registry scan and the intended active tools", async () => {
	const { owner, harness } = await worker();
	try {
		const scans = vi.spyOn(harness.getExtensionRunner(), "getAllRegisteredTools");
		const active = [...owner.getActiveTools(), "mcp_fx_b"];
		registerToolsPreservingActiveSet(owner, [tool("mcp_fx_c"), tool("mcp_fx_b"), tool("mcp_fx_a")], active);

		expect(scans).toHaveBeenCalledTimes(1);
		expect(owner.getActiveTools()).toEqual(active);
		expect(
			owner
				.getAllTools()
				.map(({ name }) => name)
				.filter((name) => name.startsWith("mcp_fx_")),
		).toEqual(["mcp_fx_a", "mcp_fx_b", "mcp_fx_c"]);
	} finally {
		vi.restoreAllMocks();
		harness.cleanup();
	}
});

it("does not leak a partial catalog into a later refresh when a reserved name is rejected", async () => {
	const { owner, harness } = await worker();
	try {
		expect(() => registerToolsPreservingActiveSet(owner, [tool("mcp_fx_first"), tool("tool_search")])).toThrow(
			/reserved/,
		);
		owner.registerTool(tool("mcp_fx_later"));
		const names = owner.getAllTools().map(({ name }) => name);
		expect(names).toContain("mcp_fx_later");
		expect(names).not.toContain("mcp_fx_first");
	} finally {
		harness.cleanup();
	}
});

// #8651: Array.map skips holes but the publication loop iterates them.
it("rejects a sparse batch before the first tool can appear on a later refresh", async () => {
	const { owner, harness } = await worker();
	try {
		const batch = [tool("mcp_fx_first")];
		batch.length = 2;
		expect(() => owner.registerTools?.(batch)).toThrow(/Missing tool definition/);
		owner.registerTool(tool("mcp_fx_later"));
		expect(owner.getAllTools().map(({ name }) => name)).not.toContain("mcp_fx_first");
	} finally {
		harness.cleanup();
	}
});
