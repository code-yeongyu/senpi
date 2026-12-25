import { resolveExtensionMcpServer } from "../../../src/core/extensions/builtin/mcp/config-extension.ts";
import type { McpServerDeclaration } from "../../../src/core/extensions/builtin/mcp/config-schema.ts";
import {
	writeMcpCachedServer,
	type McpCachedServerCatalog,
} from "../../../src/core/extensions/builtin/mcp/catalog-cache.ts";
import { createMcpExtension } from "../../../src/core/extensions/builtin/mcp/index.ts";
import { McpService } from "../../../src/core/extensions/builtin/mcp/service.ts";
import toolSearchExtension from "../../../src/core/extensions/builtin/tool-search/index.ts";
import { ENV_AGENT_DIR } from "../../../src/config.ts";
import type { ExtensionAPI, ExtensionFactory } from "../../../src/core/extensions/types.ts";
import { createHarness, getMessageText, type Harness } from "../../suite/harness.ts";
import { startLazyHttpMcpServer, type LazyFixtureTool } from "./lazy-http-server.ts";
import { makeRoot, type TestRoot } from "./service-lifecycle.ts";

export const DAY_MS = 24 * 60 * 60 * 1000;
export const HOUR_MS = 60 * 60 * 1000;

export const LOOKUP_SCHEMA = {
	type: "object",
	properties: { value: { type: "string" } },
	required: [],
};

export const SEED_LOOKUP = { name: "lookup", description: "Look up a fixture value", inputSchema: LOOKUP_SCHEMA };
export const SEED_OLD = { name: "seed_old", description: "Old shipped tool", inputSchema: LOOKUP_SCHEMA };
export const LIVE_LOOKUP: LazyFixtureTool = {
	name: "lookup",
	description: "Look up a fixture value",
	inputSchema: LOOKUP_SCHEMA,
};

export type SeedExposure = "direct" | "search" | "auto" | "proxy";
export type ExtensionFactoryEntry = ExtensionFactory | { readonly factory: ExtensionFactory; readonly path: string };

export interface SeedToolDeclaration {
	readonly name: string;
	readonly description?: string;
	readonly inputSchema: Record<string, unknown>;
}

export interface SeedDeclaration {
	readonly serverVersion: string;
	readonly fetchedAt: number;
	readonly tools: readonly SeedToolDeclaration[];
}

export interface SeededHarness {
	readonly root: TestRoot;
	readonly fixture: Awaited<ReturnType<typeof startLazyHttpMcpServer>>;
	readonly service: McpService;
	readonly harness: Harness;
	readonly declaration: McpServerDeclaration;
}

export interface SeededHarnessBaseOptions {
	readonly cleanupTasks: Array<() => Promise<void>>;
	readonly extraFactories?: readonly ExtensionFactoryEntry[];
	readonly withToolSearch?: boolean;
}

export interface SeededHarnessOptions extends SeededHarnessBaseOptions {
	readonly tools?: readonly LazyFixtureTool[];
	readonly saved?: (configHash: string) => McpCachedServerCatalog;
	readonly exposure?: SeedExposure;
}

export function useSeedRoot(slug: string, cleanupTasks: Array<() => Promise<void>>): TestRoot {
	const root = makeRoot("2215-seed-" + slug, cleanupTasks);
	process.env[ENV_AGENT_DIR] = root.agentDir;
	return root;
}

export function seededDeclaration(
	url: string,
	seedCatalog: SeedDeclaration,
	exposure: SeedExposure = "direct",
): McpServerDeclaration {
	return {
		type: "http",
		url,
		auth: false,
		exposure,
		lifecycle: "lazy",
		seedCatalog,
	} as McpServerDeclaration;
}

export function savedCatalog(
	configHash: string,
	fetchedAt: number,
	tools: readonly SeedToolDeclaration[],
	extra: Partial<McpCachedServerCatalog> = {},
): McpCachedServerCatalog {
	return {
		configHash,
		credentialIdentity: "none",
		fetchedAt,
		tools: tools.map((tool) => ({
			name: tool.name,
			...(tool.description === undefined ? {} : { description: tool.description }),
			inputSchema: tool.inputSchema,
		})),
		resources: [],
		prompts: [],
		...extra,
	};
}

export async function startSeededHarnessWithDeclaration(
	root: TestRoot,
	declaration: McpServerDeclaration,
	options: SeededHarnessBaseOptions,
): Promise<{ readonly root: TestRoot; readonly service: McpService; readonly harness: Harness }> {
	const { cleanupTasks } = options;
	const service = new McpService();
	cleanupTasks.push(() => service.dispose("quit"));
	const extensionFactories: ExtensionFactoryEntry[] = [
		(pi: ExtensionAPI) => {
			pi.registerMcpServer("fx", declaration);
		},
		...(options.extraFactories ?? []),
		...(options.withToolSearch === true
			? [{ factory: toolSearchExtension as ExtensionFactory, path: "<builtin:tool-search>" }]
			: []),
		(pi: ExtensionAPI) => createMcpExtension(service)(pi),
	];
	const harness = await createHarness({ extensionFactories });
	cleanupTasks.push(async () => harness.cleanup());
	await harness.session.bindExtensions({ mode: "tui" });
	if ((await service.whenAttachSettled(10_000)) !== "settled") throw new Error("MCP attach did not settle");
	return { root, service, harness };
}

export async function startSeededHarness(
	slug: string,
	seedCatalog: SeedDeclaration,
	options: SeededHarnessOptions,
): Promise<SeededHarness> {
	const { cleanupTasks } = options;
	const root = useSeedRoot(slug, cleanupTasks);
	const fixture = await startLazyHttpMcpServer(options.tools ?? [LIVE_LOOKUP]);
	cleanupTasks.push(() => fixture.close());
	const declaration = seededDeclaration(fixture.url, seedCatalog, options.exposure);
	if (options.saved !== undefined) {
		const resolved = resolveExtensionMcpServer("fx", declaration, "<test-extension>", root.cwd);
		if (resolved.configHash === undefined) throw new Error("missing extension config hash");
		await writeMcpCachedServer(root.agentDir, "fx", options.saved(resolved.configHash));
	}
	const { service, harness } = await startSeededHarnessWithDeclaration(root, declaration, options);
	return { root, fixture, service, harness, declaration };
}

export function toolResultTexts(harness: Harness, toolName: string): string[] {
	return harness.session.messages
		.filter((message) => message.role === "toolResult" && message.toolName === toolName)
		.map((message) => getMessageText(message));
}
