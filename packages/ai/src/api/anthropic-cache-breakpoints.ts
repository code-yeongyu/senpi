/** The Messages API refuses a request whose blocks carry more than four `cache_control` markers (senpi#8628). */
export const MAX_ANTHROPIC_CACHE_BREAKPOINTS = 4;

type Marked = { cache_control?: unknown };

/** A Messages API request as far as its cache markers go: system blocks, tool definitions and turns. */
export type CacheBreakpointRequest = {
	system?: unknown;
	tools?: readonly unknown[];
	messages: readonly { content: unknown }[];
};

function isMarked(value: unknown): value is Marked {
	return typeof value === "object" && value !== null && "cache_control" in value && value.cache_control != null;
}

function blocksOf(content: unknown): readonly unknown[] {
	return Array.isArray(content) ? content : [];
}

function markedBlocks(content: unknown): Marked[] {
	const marked: Marked[] = [];
	for (const block of blocksOf(content)) {
		if (isMarked(block)) marked.push(block);
		if (typeof block === "object" && block !== null && "content" in block)
			marked.push(...markedBlocks(block.content));
	}
	return marked;
}

/**
 * Every marked block, most valuable first: the system prompt and the tool definitions (a prefix other sessions share),
 * then the turns from the newest back, because the latest checkpoint is what the next request reads.
 */
function markersByValue(request: CacheBreakpointRequest): Marked[] {
	return [
		...blocksOf(request.system).filter(isMarked),
		...(request.tools ?? []).filter(isMarked),
		...[...request.messages].reverse().flatMap((message) => markedBlocks(message.content).reverse()),
	];
}

export function countCacheBreakpoints(request: CacheBreakpointRequest): number {
	return markersByValue(request).length;
}

/**
 * Keeps a request within the API's breakpoint limit: past the limit, the oldest turn markers are dropped first, so
 * the system, tools and the latest checkpoints stay. Every builder that sets `cache_control` ends with this.
 */
export function capCacheBreakpoints(request: CacheBreakpointRequest): void {
	for (const block of markersByValue(request).slice(MAX_ANTHROPIC_CACHE_BREAKPOINTS)) delete block.cache_control;
}
