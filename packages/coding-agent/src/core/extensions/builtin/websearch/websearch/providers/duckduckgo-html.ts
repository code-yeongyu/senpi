import { providerUrl } from "../provider-endpoints.ts";
import type { BuiltSearchRequest, SearchResultItem } from "../types.ts";
import type { BuildContext, FetchedPage, ProviderModule } from "./shared.ts";
import { appendDomainFilters, browserHeaders, cleanText, collect, externalResultUrl, result } from "./shared.ts";

const DUCKDUCKGO_HOME_URL = "https://html.duckduckgo.com/";

/** A result links through DuckDuckGo's own redirect, which carries the page's address in `uddg`. */
function duckDuckGoResultUrl(href: string | null | undefined): string | undefined {
	if (!href) return undefined;
	let target: string;
	try {
		const url = new URL(href, DUCKDUCKGO_HOME_URL);
		target = url.searchParams.get("uddg") ?? url.href;
	} catch {
		return undefined;
	}
	return externalResultUrl(target, DUCKDUCKGO_HOME_URL, ["duckduckgo.com"]);
}

function normalizeDuckDuckGoHtml(document: Document): SearchResultItem[] {
	const items: Array<SearchResultItem | null> = [];
	for (const row of document.querySelectorAll(".result__body")) {
		const anchor = row.querySelector("a.result__a");
		const url = duckDuckGoResultUrl(anchor?.getAttribute("href"));
		items.push(
			result(cleanText(anchor?.textContent), url, cleanText(row.querySelector("a.result__snippet")?.textContent)),
		);
	}
	return collect(items);
}

/**
 * DuckDuckGo answers throttled clients with an "anomaly" page instead of results, with status 200 or 202,
 * so the body is the only reliable signal.
 */
function detectDuckDuckGoChallenge(page: FetchedPage): string | undefined {
	return page.body.includes("anomaly-modal") || page.body.includes("anomaly.js") ? "anomaly page" : undefined;
}

export const duckDuckGoHtmlProvider: ProviderModule = {
	responseFormat: "html",
	// The no-JS frontend is a POST form; sending it the way its own form does keeps the request browser-shaped.
	buildRequest({ config, request, allowedDomains, blockedDomains }: BuildContext): BuiltSearchRequest {
		const form = new URLSearchParams({
			q: appendDomainFilters(request.query, allowedDomains, blockedDomains),
			kl: "us-en",
			b: "",
		});
		return {
			url: providerUrl(config),
			init: {
				method: "POST",
				headers: browserHeaders(DUCKDUCKGO_HOME_URL, {
					"Content-Type": "application/x-www-form-urlencoded",
				}),
			},
			form: form.toString(),
		};
	},
	detectChallenge: detectDuckDuckGoChallenge,
	normalizeDocument: normalizeDuckDuckGoHtml,
};
