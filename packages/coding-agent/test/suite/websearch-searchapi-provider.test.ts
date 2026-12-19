import { afterEach, describe, expect, it, vi } from "vitest";

import { validateProviderConfig } from "../../src/core/extensions/builtin/websearch/websearch/config.ts";
import {
	buildSearchRequest,
	normalizeSearchResponse,
} from "../../src/core/extensions/builtin/websearch/websearch/providers.ts";
import { performSearch } from "../../src/core/extensions/builtin/websearch/websearch/search.ts";
import type { SearchRequest, WebsearchConfig } from "../../src/core/extensions/builtin/websearch/websearch/types.ts";

// SearchApi: keyed GET https://www.searchapi.io/api/v1/search?engine=google&q=... with a Bearer key.
// Google serves up to ten organic results per page and takes no page size, so a larger count reads page 2.
// No live network: fetch is stubbed per test.
function singleEngine(maxResults?: number) {
	const config: WebsearchConfig = {
		strategy: "priority",
		fallback: true,
		auto: false,
		providers:
			maxResults === undefined
				? [{ provider: "searchapi", apiKey: "sa-test" }]
				: [{ provider: "searchapi", apiKey: "sa-test", maxResults }],
	};
	return config;
}

const REQUEST: SearchRequest = { query: "typescript satisfies operator", maxResults: 15 };

function organicPage(page: number, count: number) {
	return {
		search_metadata: { status: "Success" },
		organic_results: Array.from({ length: count }, (_value, index) => ({
			position: index + 1,
			title: `R${page}-${index}`,
			link: `https://example.com/${page}/${index}`,
			snippet: `snippet ${page}-${index}`,
		})),
		pagination: { current: page, next: `https://www.google.com/search?start=${page * 10}` },
	};
}

describe("vendored websearch searchapi provider", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("requires an api key and accepts one", () => {
		const missing = validateProviderConfig({ provider: "searchapi" });
		expect(missing.ok).toBe(false);
		if (!missing.ok) expect(missing.reason).toBe("missing_api_key");

		expect(validateProviderConfig({ provider: "searchapi", apiKey: "sa-test" }).ok).toBe(true);
	});

	it("sends a keyed GET with engine=google and the query, and no page size", () => {
		const request = buildSearchRequest(
			{ provider: "searchapi", apiKey: "sa-test" },
			{ query: "current docs", maxResults: 5 },
		);
		const url = new URL(request.url);

		expect(url.origin + url.pathname).toBe("https://www.searchapi.io/api/v1/search");
		expect(url.search).toBe("?engine=google&q=current+docs");
		expect(request.init.method).toBe("GET");
		expect(request.init.headers.Authorization).toBe("Bearer sa-test");
		expect(request.init.headers.Accept).toBe("application/json");
		expect(request.body).toBeUndefined();
	});

	it("turns domain filters into site: terms in the query", () => {
		const allowed = new URL(
			buildSearchRequest(
				{ provider: "searchapi", apiKey: "sa-test", allowedDomains: ["docs.example.com"] },
				{ query: "current docs", maxResults: 5 },
			).url,
		);
		expect(allowed.searchParams.get("q")).toBe("current docs site:docs.example.com");

		const blocked = new URL(
			buildSearchRequest(
				{ provider: "searchapi", apiKey: "sa-test", blockedDomains: ["spam.example.com"] },
				{ query: "current docs", maxResults: 5 },
			).url,
		);
		expect(blocked.searchParams.get("q")).toBe("current docs -site:spam.example.com");
	});

	it("honors a baseUrl override", () => {
		const request = buildSearchRequest(
			{ provider: "searchapi", apiKey: "sa-test", baseUrl: "https://search-gateway.example.com/search" },
			{ query: "q", maxResults: 5 },
		);

		expect(new URL(request.url).origin + new URL(request.url).pathname).toBe(
			"https://search-gateway.example.com/search",
		);
	});

	it("normalizes organic results, keeps goto links and names their site, and drops link-less entries", async () => {
		const results = await normalizeSearchResponse("searchapi", {
			organic_results: [
				{
					title: "Docs",
					link: "https://docs.example.com/page",
					snippet: "  SearchApi   snippet  ",
					domain: "docs.example.com",
				},
				{
					title: "Thread",
					link: "https://www.google.com/goto?url=CAESabc",
					snippet: "A thread",
					source: "Reddit · r/typescript",
				},
				{ title: "No link" },
				{ title: "Not http", link: "ftp://files.example.com/a" },
			],
		});

		expect(results).toEqual([
			{
				title: "Docs",
				url: "https://docs.example.com/page",
				snippet: "SearchApi snippet",
				source: "docs.example.com",
			},
			{
				title: "Thread",
				url: "https://www.google.com/goto?url=CAESabc",
				snippet: "A thread",
				source: "Reddit · r/typescript",
			},
		]);
	});

	it("treats Google's no-results answer as an empty result, not a failure", async () => {
		const fetchMock = vi.fn(async () =>
			Response.json({ search_metadata: { status: "Success" }, error: "Google didn't return any results." }),
		);
		vi.stubGlobal("fetch", fetchMock);

		const details = await performSearch(singleEngine(), { query: "zxqv nothing", maxResults: 5 });

		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(details.results).toEqual([]);
		expect(details.error).toContain("returned no results");
		expect(details.error).not.toContain("Search provider searchapi failed");
	});

	it("treats a successful answer with neither results nor an error as empty", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => Response.json({ search_metadata: { status: "Success" } })),
		);

		const details = await performSearch(singleEngine(), { query: "q", maxResults: 5 });

		expect(details.results).toEqual([]);
		expect(details.error).toContain("returned no results");
	});

	it("fails on any other error inside a 200 answer", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => Response.json({ error: "Engine timed out, please retry." })),
		);

		const details = await performSearch(singleEngine(), { query: "q", maxResults: 5 });

		expect(details.results).toEqual([]);
		expect(details.error).toContain("Engine timed out, please retry.");
		expect(details.error).not.toContain("returned no results");
	});

	it("surfaces an invalid key as an HTTP 401 failure", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => Response.json({ error: "Invalid API key." }, { status: 401 })),
		);

		const details = await performSearch(singleEngine(), { query: "q", maxResults: 5 });

		expect(details.error).toContain("401");
		expect(details.error).toContain("Invalid API key.");
	});

	it("reads one page for up to ten results and trims to the count", async () => {
		const calls: string[] = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: string | URL | Request) => {
				calls.push(new URL(String(input)).search);
				return Response.json(organicPage(1, 10));
			}),
		);

		const details = await performSearch(singleEngine(), { query: "q", maxResults: 3 });

		expect(calls).toEqual(["?engine=google&q=q"]);
		expect(details.results.map((item) => item.url)).toEqual([
			"https://example.com/1/0",
			"https://example.com/1/1",
			"https://example.com/1/2",
		]);
	});

	it("reads page 2 when the count is above ten", async () => {
		const pages: Array<string | null> = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: string | URL | Request) => {
				const url = new URL(String(input));
				pages.push(url.searchParams.get("page"));
				expect(url.searchParams.get("num")).toBeNull();
				return Response.json(organicPage(Number(url.searchParams.get("page") ?? "1"), 10));
			}),
		);

		const details = await performSearch(singleEngine(), REQUEST);

		expect(pages).toEqual([null, "2"]);
		expect(details.error).toBeUndefined();
		expect(details.results.length).toBe(15);
		expect(details.results[0]?.url).toBe("https://example.com/1/0");
		expect(details.results[14]?.url).toBe("https://example.com/2/4");
	});

	it("stops at two pages even when the call asks for more, and when Google has no next page", async () => {
		const fetchMock = vi.fn(async (input: string | URL | Request) => {
			const page = Number(new URL(String(input)).searchParams.get("page") ?? "1");
			return Response.json(organicPage(page, 10));
		});
		vi.stubGlobal("fetch", fetchMock);

		const many = await performSearch(singleEngine(), { query: "q", maxResults: 50, maxResultsFromCall: true });
		expect(fetchMock).toHaveBeenCalledTimes(2);
		expect(many.results.length).toBe(20);

		const lastPage = vi.fn(async () => Response.json({ ...organicPage(1, 6), pagination: { current: 1 } }));
		vi.stubGlobal("fetch", lastPage);

		const short = await performSearch(singleEngine(), REQUEST);
		expect(lastPage).toHaveBeenCalledTimes(1);
		expect(short.results.length).toBe(6);
	});
});
