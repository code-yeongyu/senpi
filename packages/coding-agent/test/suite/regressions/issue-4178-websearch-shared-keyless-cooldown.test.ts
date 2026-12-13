import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createWebSearchTool } from "../../../src/core/extensions/builtin/websearch/websearch/tool.ts";
import type {
	SearchProviderEntry,
	WebsearchConfig,
} from "../../../src/core/extensions/builtin/websearch/websearch/types.ts";
import { registryWith, toolContext } from "../websearch-native-search-model-fixtures.ts";

// senpi#4178: exercise the actual shared admission used by independent web_search tools.
const T0 = Date.parse("2026-12-08T00:00:00Z");

function rateLimited() {
	return new Response("Too Many Requests", { status: 429, headers: { "Retry-After": "30" } });
}

async function search(entry: SearchProviderEntry, trusted = true) {
	const config: WebsearchConfig = { strategy: "priority", fallback: true, auto: false, providers: [entry] };
	const tool = createWebSearchTool(() => ({ ok: true, config, source: "test" }));
	const result = await tool.execute("search", { query: "shared capacity" }, undefined, undefined, {
		...toolContext(undefined, registryWith([])),
		cwd: "/test-project",
		isProjectTrusted: () => trusted,
		tools: [],
		executeTool: vi.fn(),
		reportToolResult: vi.fn(),
		issuedByModel: true,
	});
	if (!result.details || "phase" in result.details) throw new Error("Expected a completed search");
	return {
		attempt: result.details.attempts?.[0],
		text: result.content[0]?.type === "text" ? result.content[0].text : "",
	};
}

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"], now: T0 });
});

afterEach(() => {
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

describe("issue #4178: keyless cooldown across web_search instances", () => {
	it("shares a 429 until expiry and only suggests configuration paths trusted by the current caller", async () => {
		const fetchMock = vi.fn(async () => rateLimited());
		vi.stubGlobal("fetch", fetchMock);
		const route = { provider: "exa-mcp", id: "sequential" } satisfies SearchProviderEntry;
		const first = await search(route);
		expect(first.attempt?.blocked).toBe("rate_limited");
		expect(first.text).toContain(join("/test-project", ".senpi", "websearch.json"));

		const second = await search(route, false);
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(second.attempt?.skipped).toBe(true);
		expect(second.text).toContain("exa-mcp/sequential");
		expect(second.text).toContain("SearXNG");
		expect(second.text).not.toContain("test-project");

		vi.setSystemTime(T0 + 60_000);
		await search(route);
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	it("skips a queued search when the two requests ahead of it get rate-limited", async () => {
		const full = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let requests = 0;
		vi.stubGlobal("fetch", async () => {
			if (++requests === 2) full.resolve();
			await release.promise;
			return rateLimited();
		});
		const calls = Array.from({ length: 3 }, () => search({ provider: "exa-mcp", id: "concurrent" }));
		await full.promise;
		release.resolve();
		const results = await Promise.all(calls);

		expect(requests).toBe(2);
		expect(results.filter((result) => result.attempt?.skipped)).toHaveLength(1);
	});

	it.each(["exa", "parallel", "keenable", "firecrawl"] as const)(
		"a keyed %s 429 does not trigger free-route guidance or backoff",
		async (provider) => {
			const fetchMock = vi.fn(async () => rateLimited());
			vi.stubGlobal("fetch", fetchMock);
			const route = { provider, apiKey: "test-only" };
			const first = await search(route);
			expect(first.text).toContain("HTTP 429");
			expect.soft(first.text).not.toContain("Free search routes");

			await search(route);
			expect(fetchMock).toHaveBeenCalledTimes(2);
		},
	);
});
