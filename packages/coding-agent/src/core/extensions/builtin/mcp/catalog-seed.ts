import type { McpCachedServerCatalog } from "./catalog-cache.ts";
import type { McpListedTool } from "./tool-contracts.ts";

/** A tool in an extension's shipped seed catalog: the saved-cache tool shape without runtime-only fields. */
export interface McpSeedTool {
	readonly name: string;
	readonly description?: string;
	readonly inputSchema: object;
	readonly outputSchema?: boolean | object;
	readonly annotations?: object;
}

/** A shipped tool list for an extension-declared remote server (the `seedCatalog` declaration field). */
export interface McpSeedCatalog {
	readonly serverVersion: string;
	readonly fetchedAt: number;
	readonly tools: readonly McpSeedTool[];
}

/** A seed the declaration cannot use; merge refuses the declaration with this message. */
export class McpSeedCatalogError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "McpSeedCatalogError";
	}
}

/** Why a declaration's `seedCatalog` is invalid, or undefined when it can ship (or is absent). */
export function seedCatalogProblem(server: {
	readonly type?: string;
	readonly url?: string;
	readonly seedCatalog?: unknown;
}): string | undefined {
	const seed = server.seedCatalog;
	if (seed === undefined) return undefined;
	const type = server.type ?? (server.url === undefined || server.url.trim().length === 0 ? "stdio" : "http");
	if (type !== "http") return "seedCatalog is only valid for a remote (http) server";
	if (!isRecord(seed)) return "seedCatalog: must be an object";
	const seedRecord = seed;
	if (typeof seedRecord.serverVersion !== "string" || seedRecord.serverVersion.trim().length === 0) {
		return "seedCatalog.serverVersion: must not be blank";
	}
	if (
		typeof seedRecord.fetchedAt !== "number" ||
		!Number.isFinite(seedRecord.fetchedAt) ||
		seedRecord.fetchedAt <= 0
	) {
		return "seedCatalog.fetchedAt: must be a positive epoch timestamp in milliseconds";
	}
	if (!Array.isArray(seedRecord.tools) || seedRecord.tools.length === 0) {
		return "seedCatalog.tools: must contain at least one tool";
	}
	const seen = new Set<string>();
	for (const [index, tool] of seedRecord.tools.entries()) {
		const at = "seedCatalog.tools[" + index + "]";
		if (!isRecord(tool)) return at + ": must be an object";
		const name = tool.name;
		if (typeof name !== "string" || name.trim().length === 0) return at + ".name: must not be blank";
		if (seen.has(name)) return at + '.name: duplicate tool name "' + name + '"';
		seen.add(name);
		if (tool.description !== undefined && typeof tool.description !== "string") {
			return at + ".description: must be a string";
		}
		if (!isRecord(tool.inputSchema)) return at + ".inputSchema: must be a JSON Schema object";
		if (tool.outputSchema !== undefined && typeof tool.outputSchema !== "boolean" && !isRecord(tool.outputSchema)) {
			return at + ".outputSchema: must be a boolean or a JSON Schema object";
		}
		if (tool.annotations !== undefined && !isRecord(tool.annotations)) {
			return at + ".annotations: must be an object";
		}
	}
	return undefined;
}

/** Build the in-memory catalog an extension's seed ships, keyed by the server's current identity. */
export function seedCatalogToCachedServer(
	seed: McpSeedCatalog,
	configHash: string,
	credentialIdentity: string | undefined,
): McpCachedServerCatalog {
	const tools: McpListedTool[] = seed.tools.map((tool) => ({
		name: tool.name,
		...(tool.description === undefined ? {} : { description: tool.description }),
		inputSchema: tool.inputSchema as McpListedTool["inputSchema"],
		...(tool.outputSchema === undefined ? {} : { outputSchema: tool.outputSchema as McpListedTool["outputSchema"] }),
		...(tool.annotations === undefined ? {} : { annotations: tool.annotations as McpListedTool["annotations"] }),
	}));
	return {
		configHash,
		...(credentialIdentity === undefined ? {} : { credentialIdentity }),
		fetchedAt: seed.fetchedAt,
		tools,
		resources: [],
		prompts: [],
		resourceTemplates: [],
	};
}

/**
 * Pick the list a server serves from: a newer saved catalog wins over the seed;
 * with no saved catalog, or an older one, the seed is used. A seed dated after now
 * (a wrong clock here or where it was built) proves nothing about its age, so any
 * saved catalog wins over it: otherwise the live list would lose in every session.
 */
export function selectServerCatalog(
	saved: McpCachedServerCatalog | undefined,
	seed: McpCachedServerCatalog | undefined,
	now = Date.now(),
): McpCachedServerCatalog | undefined {
	if (seed === undefined) return saved;
	if (saved === undefined) return seed;
	return seed.fetchedAt > now || saved.fetchedAt > seed.fetchedAt ? saved : seed;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
