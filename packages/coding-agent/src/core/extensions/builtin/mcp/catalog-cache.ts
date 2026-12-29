import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { getAgentDir } from "../../../../config.ts";
import { redactResolvedReferenceData } from "../../../config-reference-redaction.ts";
import { lockWithLossHandling } from "../../../file-lock.ts";
import { isEphemeralIdentity } from "./config-identity-key.ts";
import type { McpServerDeclaredConfig } from "./config-schema.ts";
import type { ServerConnection } from "./connection.ts";
import { collectAllPages } from "./expose/pagination.ts";
import { listMcpTools } from "./tool-client.ts";
import type { McpListedTool as ListedTool } from "./tool-contracts.ts";
import { isModernMcpClient } from "./modern/request.ts";
import {
	MCP_LIST_KINDS,
	McpListCacheHintsRecorder,
	type McpListHintsByKind,
	mcpListsPastTtl,
	normalizeListCacheHints,
} from "./list-cache-hints.ts";

export { type McpListCacheHints, type McpListKind, mcpListsPastTtl } from "./list-cache-hints.ts";

type ListedResource = Awaited<ReturnType<Client["listResources"]>>["resources"][number];
type ListedResourceTemplate = Awaited<ReturnType<Client["listResourceTemplates"]>>["resourceTemplates"][number];
type ListedPrompt = Awaited<ReturnType<Client["listPrompts"]>>["prompts"][number];

export interface McpCatalogCacheFile {
	readonly version: 1;
	readonly servers: Record<string, McpCachedServerCatalog>;
}

export interface McpCachedServerCatalog {
	readonly modern?: boolean;
	readonly configHash: string;
	/** Matches the same local server started in any folder (`folderFreeHash`). */
	readonly folderFreeHash?: string;
	readonly credentialIdentity?: string;
	readonly fetchedAt: number;
	readonly tools: ListedTool[];
	readonly resources: ListedResource[];
	readonly resourceTemplates?: ListedResourceTemplate[];
	readonly prompts: ListedPrompt[];
	readonly instructions?: string;
	readonly listCacheHints?: McpListHintsByKind;
}

const CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const EMPTY_CACHE: McpCatalogCacheFile = { version: 1, servers: {} };

export function getMcpCatalogCachePath(agentDir = getAgentDir()): string {
	return join(agentDir, "cache", "mcp-cache.json");
}

export async function readMcpCatalogCache(agentDir?: string): Promise<McpCatalogCacheFile> {
	try {
		const parsed: unknown = JSON.parse(await readFile(getMcpCatalogCachePath(agentDir), "utf8"));
		return normalizeCacheFile(parsed);
	} catch {
		return EMPTY_CACHE;
	}
}

export function getValidCachedServer(
	cache: McpCatalogCacheFile,
	serverName: string,
	configHash: string,
	credentialIdentity = "none",
): McpCachedServerCatalog | undefined {
	const cached = cache.servers[serverName];
	if (cached === undefined) return undefined;
	if (cached.configHash !== configHash) return undefined;
	if (
		cached.credentialIdentity !== credentialIdentity &&
		!(credentialIdentity === "none" && cached.credentialIdentity === undefined)
	) {
		return undefined;
	}
	return cached;
}

export function cachedCatalogNeedsRefresh(cached: McpCachedServerCatalog, now = Date.now()): boolean {
	return now - cached.fetchedAt > CACHE_TTL_MS || mcpListsPastTtl(cached, MCP_LIST_KINDS, now);
}

export async function collectServerCatalogForCache(
	connection: ServerConnection,
	config: Pick<McpServerDeclaredConfig, "requestTimeoutMs">,
	configHash: string,
	credentialIdentity?: string,
	folderFreeHash?: string,
): Promise<McpCachedServerCatalog> {
	const client = connection.client;
	const hints = new McpListCacheHintsRecorder();
	const tools = await collectAllPages<ListedTool>((cursor) =>
		hints.observe(
			"tools",
			listMcpTools(client, cursor === undefined ? {} : { cursor }, {
				timeout: config.requestTimeoutMs,
			}),
		),
	);
	const resources = await collectOptionalPages<ListedResource>((cursor) =>
		hints.observe(
			"resources",
			client.listResources(cursor === undefined ? {} : { cursor }, {
				timeout: config.requestTimeoutMs,
			}),
		),
	);
	const prompts = await collectOptionalPages<ListedPrompt>((cursor) =>
		hints.observe(
			"prompts",
			client.listPrompts(cursor === undefined ? {} : { cursor }, {
				timeout: config.requestTimeoutMs,
			}),
		),
	);
	const resourceTemplates = await collectOptionalPages<ListedResourceTemplate>((cursor) =>
		hints.observe(
			"resourceTemplates",
			client.listResourceTemplates(cursor === undefined ? {} : { cursor }, {
				timeout: config.requestTimeoutMs,
			}),
		),
	);
	const listCacheHints = hints.result();
	return {
		configHash,
		...(folderFreeHash === undefined ? {} : { folderFreeHash }),
		...(isModernMcpClient(client) ? { modern: true } : {}),
		credentialIdentity,
		fetchedAt: Date.now(),
		instructions: client.getInstructions(),
		...(listCacheHints === undefined ? {} : { listCacheHints }),
		prompts,
		resources,
		resourceTemplates,
		tools: tools.items,
	};
}

export async function writeMcpCachedServer(
	agentDir: string | undefined,
	serverName: string,
	server: McpCachedServerCatalog,
	isCurrent?: () => boolean,
): Promise<void> {
	// Without a valid installation key nothing keyed is persisted (senpi#3858).
	if (isEphemeralIdentity(server.configHash) || isEphemeralIdentity(server.credentialIdentity)) return;
	if (isCurrent?.() === false) return;
	const path = getMcpCatalogCachePath(agentDir);
	await mkdir(dirname(path), { recursive: true });
	const lock = await lockWithLossHandling(dirname(path), {
		lockfilePath: `${path}.lock`,
		realpath: false,
		retries: { retries: 50, factor: 1.2, minTimeout: 20, maxTimeout: 200 },
		stale: 30_000,
	});
	try {
		if (isCurrent?.() === false) return;
		const cache = await readMcpCatalogCache(agentDir);
		if (isCurrent?.() === false) return;
		const persisted = redactResolvedReferenceData(server);
		const next: McpCatalogCacheFile = {
			version: 1,
			servers: { ...cache.servers, [serverName]: persisted },
		};
		await atomicWriteJson(path, next, isCurrent, lock.assertHeld);
	} finally {
		await lock.release();
	}
}

async function collectOptionalPages<TItem>(listFn: (cursor: string | undefined) => Promise<unknown>): Promise<TItem[]> {
	try {
		const result = await collectAllPages<TItem>((cursor) => listFn(cursor) as Promise<{ items?: TItem[] }>);
		return result.items;
	} catch {
		return [];
	}
}

async function atomicWriteJson(
	path: string,
	value: unknown,
	isCurrent?: () => boolean,
	assertHeld?: () => void,
): Promise<void> {
	await mkdir(dirname(path), { recursive: true });
	const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
	try {
		await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
		if (isCurrent?.() === false) return;
		assertHeld?.();
		await rename(tmp, path);
	} finally {
		await rm(tmp, { force: true });
	}
}

function normalizeCacheFile(value: unknown): McpCatalogCacheFile {
	if (!isRecord(value) || value.version !== 1 || !isRecord(value.servers)) return EMPTY_CACHE;
	const servers: Record<string, McpCachedServerCatalog> = {};
	for (const [name, server] of Object.entries(value.servers)) {
		const normalized = normalizeCachedServer(server);
		if (normalized !== undefined) servers[name] = normalized;
	}
	return { version: 1, servers };
}

function normalizeCachedServer(value: unknown): McpCachedServerCatalog | undefined {
	if (!isRecord(value) || typeof value.configHash !== "string" || typeof value.fetchedAt !== "number") {
		return undefined;
	}
	const tools = normalizeTools(value.tools, value.modern === true);
	if (tools === undefined) return undefined;
	const resources = Array.isArray(value.resources) ? (value.resources as ListedResource[]) : [];
	const prompts = Array.isArray(value.prompts) ? (value.prompts as ListedPrompt[]) : [];
	const resourceTemplates = Array.isArray(value.resourceTemplates)
		? (value.resourceTemplates as ListedResourceTemplate[])
		: [];
	const instructions = typeof value.instructions === "string" ? value.instructions : undefined;
	const listCacheHints = normalizeListCacheHints(value.listCacheHints);
	return {
		configHash: value.configHash,
		...(typeof value.folderFreeHash === "string" ? { folderFreeHash: value.folderFreeHash } : {}),
		...(value.modern === true ? { modern: true } : {}),
		credentialIdentity: typeof value.credentialIdentity === "string" ? value.credentialIdentity : undefined,
		fetchedAt: value.fetchedAt,
		instructions,
		...(listCacheHints === undefined ? {} : { listCacheHints }),
		prompts,
		resources,
		resourceTemplates,
		tools,
	};
}

function normalizeTools(value: unknown, modern: boolean): ListedTool[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const tools: ListedTool[] = [];
	for (const item of value) {
		if (!isRecord(item) || typeof item.name !== "string") return undefined;
		if (!isRecord(item.inputSchema) && !(modern && typeof item.inputSchema === "boolean")) return undefined;
		const tool: ListedTool = {
			...(modern ? item : {}),
			annotations: isRecord(item.annotations) ? (item.annotations as ListedTool["annotations"]) : undefined,
			description: typeof item.description === "string" ? item.description : undefined,
			inputSchema: item.inputSchema as ListedTool["inputSchema"],
			...(modern && (isRecord(item.outputSchema) || typeof item.outputSchema === "boolean")
				? { outputSchema: item.outputSchema }
				: {}),
			name: item.name,
		};
		// Unusable schemas stay in the cached list: legacy ones are left out when entries are built, modern ones are
		// compiled and reported on first use (catalog.ts, senpi#5402).
		tools.push(tool);
	}
	return tools;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
