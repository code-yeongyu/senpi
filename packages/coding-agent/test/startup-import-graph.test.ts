/**
 * Startup static-import-graph regression guard.
 *
 * Importing `dist/main.js` is ~70% of CLI boot wall time, and every package
 * statically reachable from it is parsed, compiled and evaluated before the
 * first frame renders — whether or not the run ever uses that package. The
 * modules asserted here are used only inside call-time code paths (a webfetch
 * tool invocation, a Claude-SDK-OAuth stream), so they belong behind the
 * repository's documented lazy boundaries and must stay there.
 *
 * The probe is Node's own loader hook, not a source scan: it records what the
 * runtime really resolves, so a deferred `await import(...)` is absent by
 * construction while any reintroduced top-level edge — direct or transitive,
 * through any re-export chain — reappears and fails this test.
 */
import { describe, expect, it } from "vitest";
import { probeImportGraph } from "./helpers/esm-import-graph-probe.ts";
import { assertWorkspaceBuildPrerequisite } from "./support/workspace-build-prerequisite.ts";

assertWorkspaceBuildPrerequisite(import.meta.url);

const repoRoot = new URL("../../..", import.meta.url).pathname;

// Probed while the file is collected: the assertions read the recorded graph, never the probe's duration (senpi#4880).
const startupGraph = await probeImportGraph(repoRoot, `${repoRoot}/packages/coding-agent/dist/main.js`);
// What the compiled binary evaluates before it: this module registers the bundled providers and sign-in flows (senpi#9712).
const binarySetupGraph = await probeImportGraph(
	repoRoot,
	`${repoRoot}/packages/coding-agent/dist/bun/runtime-setup.js`,
);

/**
 * Packages whose cost is paid on every start today and is wasted unless the
 * run actually reaches the owning feature. `pattern` matches the resolved URL
 * so a transitive edge cannot slip through under a different specifier.
 */
const DEFERRED_STARTUP_PACKAGES = [
	{
		specifier: "linkedom",
		pattern: /\/node_modules\/linkedom\//u,
		owner: "webfetch HTML conversion (core/extensions/builtin/webfetch/webfetch/content.lazy.ts)",
	},
	{
		specifier: "jsdom",
		pattern: /\/node_modules\/jsdom\//u,
		owner: "webfetch HTML conversion (core/extensions/builtin/webfetch/webfetch/content.lazy.ts)",
	},
	{
		specifier: "@anthropic-ai/claude-agent-sdk",
		pattern: /\/node_modules\/@anthropic-ai\/claude-agent-sdk\/sdk\.mjs$/u,
		owner: "claude-sdk-oauth streaming lane (core/extensions/builtin/anthropic-subscription/sdk-boundary.lazy.ts)",
	},
	{
		specifier: "undici",
		pattern: /\/node_modules\/undici\//u,
		owner: "HTTP dispatcher, webfetch and the Radius relay (core/undici.lazy.ts)",
	},
] as const;

/** Registered at startup, evaluated by the first request to the provider, the first sign-in or a token refresh (senpi#9712). */
const DEFERRED_PROVIDER_MODULES = [
	{ what: "the AWS SDK", pattern: /\/node_modules\/@aws-sdk\//u },
	{ what: "the Bedrock transport", pattern: /\/ai\/dist\/api\/bedrock-converse-stream\.js$/u },
	{ what: "the Cursor transport", pattern: /\/ai\/dist\/api\/cursor-agent\.js$/u },
	{ what: "the Devin transport", pattern: /\/ai\/dist\/api\/devin-agent\.js$/u },
	{
		what: "a sign-in flow",
		pattern:
			/\/ai\/dist\/auth\/oauth\/(?:chatgpt-subscription|cursor|devin|github-copilot|google-per-user-quota|kimi-coding|meta|openai-chatgpt|openrouter|radius|xai)\.js$/u,
	},
] as const;

describe("CLI startup import graph", () => {
	it.each(DEFERRED_PROVIDER_MODULES)("registers bundled providers without evaluating $what (#9712)", ({ pattern }) => {
		// The registration ran: its loader modules are in the graph.
		expect(
			binarySetupGraph.entries.some((entry) => /\/api\/bedrock-converse-stream\.lazy\.js$/u.test(entry.url)),
		).toBe(true);
		for (const graph of [binarySetupGraph, startupGraph]) {
			const reached = graph.entries.filter((entry) => pattern.test(entry.url));
			expect([...new Set(reached.map((entry) => entry.url))]).toEqual([]);
		}
	});

	it("keeps dist/modes/rpc/session-router-errors.js decoupled from session-registry.js (#9215)", async () => {
		const routerErrorsGraph = await probeImportGraph(
			repoRoot,
			`${repoRoot}/packages/coding-agent/dist/modes/rpc/session-router-errors.js`,
		);
		const registryReached = routerErrorsGraph.entries.filter((entry) =>
			/\/modes\/rpc\/session-registry\.js$/u.test(entry.url),
		);
		expect(registryReached.map((entry) => entry.url)).toEqual([]);
	});

	it("does not statically reach deferred heavy packages from dist/main.js", () => {
		// Guards the probe itself: a graph this small means the walk failed, not
		// that the CLI got lean, and every assertion below would pass vacuously.
		expect(startupGraph.entries.length).toBeGreaterThan(500);

		for (const { specifier, pattern, owner } of DEFERRED_STARTUP_PACKAGES) {
			const reached = startupGraph.entries.filter(
				(entry) => entry.specifier === specifier || pattern.test(entry.url),
			);
			expect(
				reached.map((entry) => entry.url),
				`${specifier} is statically reachable from dist/main.js; it must stay behind the lazy boundary owned by ${owner}`,
			).toEqual([]);
		}
	});
});
