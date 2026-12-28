import { providerUrl } from "../provider-endpoints.ts";
import type { BuiltSearchRequest, JsonObject, SearchProviderConfig, SearchResultItem } from "../types.ts";
import type { BuildContext, ProviderModule } from "./shared.ts";
import {
	appendDomainFilters,
	clamp,
	cleanText,
	collect,
	getArray,
	getObject,
	getString,
	httpUrl,
	isJsonObject,
	result,
} from "./shared.ts";

/** Google serves up to ten organic results per page and has no page-size parameter, so `num` is never sent. */
const PAGE_RESULTS = 10;
/** A search with no hits is HTTP 200 with this `error` and no `organic_results`; it is an empty answer, not a failure. */
const NO_RESULTS_ERROR = /didn't return any results/i;

function resultCount(maxResults: number): number {
	return clamp(maxResults, 1, 20);
}

function searchApiRequest(config: SearchProviderConfig, query: string, page: number): BuiltSearchRequest {
	const url = new URL(providerUrl(config));
	url.searchParams.set("engine", "google");
	url.searchParams.set("q", query);
	if (page > 1) url.searchParams.set("page", String(page));
	return {
		url: url.toString(),
		init: {
			method: "GET",
			headers: { Accept: "application/json", Authorization: `Bearer ${config.apiKey ?? ""}` },
		},
	};
}

export const searchApiProvider: ProviderModule = {
	buildRequest({ config, request, allowedDomains, blockedDomains }: BuildContext): BuiltSearchRequest {
		return searchApiRequest(config, appendDomainFilters(request.query, allowedDomains, blockedDomains), 1);
	},
	parseBody(bodyText: string): JsonObject {
		let parsed: unknown;
		try {
			parsed = JSON.parse(bodyText);
		} catch {
			return {};
		}
		if (!isJsonObject(parsed)) return {};
		const error = getString(parsed.error);
		if (!error || !NO_RESULTS_ERROR.test(error)) return parsed;
		const { error: _noResults, ...rest } = parsed;
		return rest;
	},
	responseError(data: JsonObject): string | undefined {
		const error = getString(data.error);
		return error ? `SearchApi reported an error: ${error}` : undefined;
	},
	normalizeResponse(data: JsonObject): SearchResultItem[] {
		return collect(
			getArray(data.organic_results).map((raw) => {
				const item = getObject(raw);
				const url = httpUrl(getString(item?.link));
				if (!item || !url) return null;
				// Many links are google.com/goto redirects that open the real page; `domain` (or the
				// publisher name in `source`) names the site behind them.
				const site = getString(item.domain) ?? getString(item.source);
				return result(getString(item.title) ?? url, url, cleanText(getString(item.snippet)), site);
			}),
		);
	},
	nextPage({ config, request, maxResults, allowedDomains, blockedDomains }, _page, payload, pageIndex) {
		if ((pageIndex + 1) * PAGE_RESULTS >= resultCount(maxResults)) return undefined;
		if (getArray(payload.organic_results).length === 0) return undefined;
		if (!getObject(payload.pagination)?.next) return undefined;
		const query = appendDomainFilters(request.query, allowedDomains, blockedDomains);
		return searchApiRequest(config, query, pageIndex + 2);
	},
};
