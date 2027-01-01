export type McpListKind = "tools" | "prompts" | "resources" | "resourceTemplates";

export const MCP_LIST_KINDS: readonly McpListKind[] = ["tools", "prompts", "resources", "resourceTemplates"];

/** A list result's caching hints (D-45): when its last page arrived, the smallest positive `ttlMs` over its pages,
 * and its `cacheScope`, which is recorded only: the cache is already keyed by credential identity. */
export interface McpListCacheHints {
	readonly receivedAt: number;
	readonly ttlMs?: number;
	readonly cacheScope?: string;
}

export type McpListHintsByKind = Partial<Record<McpListKind, McpListCacheHints>>;

/** Whether any of `kinds` was listed with a `ttlMs` that has run out by `now`. */
export function mcpListsPastTtl(
	cached: { readonly listCacheHints?: McpListHintsByKind },
	kinds: readonly McpListKind[],
	now = Date.now(),
): boolean {
	return kinds.some((kind) => {
		const hints = cached.listCacheHints?.[kind];
		return hints?.ttlMs !== undefined && hints.ttlMs > 0 && now >= hints.receivedAt + hints.ttlMs;
	});
}

/** Folds each list's pages into its cache hints: a fresh collection starts empty, so an absent hint
 * means today's behaviour. */
export class McpListCacheHintsRecorder {
	readonly #hints: McpListHintsByKind = {};

	async observe<TPage>(kind: McpListKind, page: Promise<TPage>): Promise<TPage> {
		const result = await page;
		const record: Record<string, unknown> = isRecord(result) ? result : {};
		const ttlMs = normalizeTtlMs(record.ttlMs);
		const cacheScope = typeof record.cacheScope === "string" ? record.cacheScope : undefined;
		const previous = this.#hints[kind];
		const smallestTtlMs =
			ttlMs === undefined || previous?.ttlMs === undefined
				? (ttlMs ?? previous?.ttlMs)
				: Math.min(ttlMs, previous.ttlMs);
		const scope = cacheScope ?? previous?.cacheScope;
		if (smallestTtlMs === undefined && scope === undefined) return result;
		this.#hints[kind] = {
			receivedAt: Date.now(),
			...(smallestTtlMs === undefined ? {} : { ttlMs: smallestTtlMs }),
			...(scope === undefined ? {} : { cacheScope: scope }),
		};
		return result;
	}

	result(): McpListHintsByKind | undefined {
		return Object.keys(this.#hints).length === 0 ? undefined : { ...this.#hints };
	}
}

function normalizeTtlMs(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

export function normalizeListCacheHints(value: unknown): McpListHintsByKind | undefined {
	if (!isRecord(value)) return undefined;
	const hints: McpListHintsByKind = {};
	for (const kind of MCP_LIST_KINDS) {
		const entry = value[kind];
		if (!isRecord(entry) || typeof entry.receivedAt !== "number") continue;
		const ttlMs = normalizeTtlMs(entry.ttlMs);
		hints[kind] = {
			receivedAt: entry.receivedAt,
			...(ttlMs === undefined ? {} : { ttlMs }),
			...(typeof entry.cacheScope === "string" ? { cacheScope: entry.cacheScope } : {}),
		};
	}
	return Object.keys(hints).length === 0 ? undefined : hints;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
