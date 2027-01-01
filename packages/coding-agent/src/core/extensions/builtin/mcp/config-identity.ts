import { createHash } from "node:crypto";
import { keyedIdentity } from "./config-identity-key.ts";
import type { McpServerDeclaredConfig } from "./config-schema.ts";

export function hashConfig(config: McpServerDeclaredConfig, agentDir?: string): string {
	return keyedIdentity(agentDir, hashableConfig(config));
}

/**
 * The identity of a local server apart from the folder it starts in, so its saved catalog can serve a session in a new
 * folder (senpi#9601). None for a server with resolved references (`mcpConnectionIdentity` joins their hash with NUL):
 * its catalog may belong to one account.
 */
export function folderFreeHash(
	config: McpServerDeclaredConfig,
	identity: string,
	agentDir: string | undefined,
): string | undefined {
	if (config.type !== "stdio" || identity.includes("\0")) return undefined;
	// Through JSON, so that a field declared as undefined and an absent one are the same server.
	return hashConfig(JSON.parse(JSON.stringify({ ...config, cwd: undefined })), agentDir);
}

/** The unkeyed identity earlier builds persisted; read only to adopt a matching cache entry. */
export function legacyHashConfig(config: McpServerDeclaredConfig): string {
	return createHash("sha256").update(hashableConfig(config)).digest("hex");
}

function hashableConfig(config: McpServerDeclaredConfig): string {
	// startupTimeoutMs is a client-side startup-race policy, not a connection or
	// catalog-shape input. Excluding it from the identity hash keeps the catalog
	// cache valid across upgrades (configs written before the field existed hash
	// identically) and avoids a needless reconnect when only the window changes.
	// A shipped seedCatalog is also not a connection input: shipping a newer list
	// must not re-key the server or discard its saved catalog.
	const hashable: Record<string, unknown> = { ...config };
	delete hashable.startupTimeoutMs;
	delete hashable.seedCatalog;
	return stableStringify(hashable);
}

function stableStringify(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
	if (typeof value === "object" && value !== null) {
		return `{${Object.keys(value)
			.sort()
			.map((key) => `${JSON.stringify(key)}:${stableStringify((value as Record<string, unknown>)[key])}`)
			.join(",")}}`;
	}
	return JSON.stringify(value);
}
