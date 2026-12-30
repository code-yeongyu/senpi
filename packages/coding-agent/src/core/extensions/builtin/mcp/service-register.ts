import type { ExtensionAPI, ExtensionUIContext } from "../../types.ts";
import type { ToolSearchService } from "../tool-search/service.ts";
import { cachedToolsToCatalogEntries, type McpToolCatalogEntry } from "./catalog.ts";
import type { ResolvedMcpConfig } from "./config-schema.ts";
import { computeMcpExposurePolicy } from "./expose/policy.ts";
import type { McpSessionRegistration } from "./expose/session.ts";
import { registerDirectMcpTools } from "./expose/session.ts";
import { ensureMcpToolCallConnection } from "./health.ts";
import { createMcpInvocationResolver } from "./invocation.ts";
import type { McpToolsRefreshTarget } from "./service-tools-changed.ts";
import type { McpConnectionEntry } from "./service-types.ts";
import type { McpRequestOrigin } from "./request-origin.ts";
import { connectAndRefreshMcpCatalog, prepareMcpAuthentication } from "./startup-race.ts";

type McpToolRegistrar = Pick<ExtensionAPI, "getActiveTools" | "setActiveTools" | "registerTool">;

/** Reuse definitions only within this binding and only for a server change.
 * Read the registration at publish time so concurrent changes see the newest definitions. */
export function mcpRefreshTarget(
	binding: {
		readonly pi: McpToolRegistrar;
		readonly registeredIdentities: ReadonlyMap<string, string>;
		readonly registration: McpSessionRegistration | undefined;
	},
	entry: McpConnectionEntry,
	publish: (previous: McpSessionRegistration | undefined) => Promise<void>,
): McpToolsRefreshTarget {
	return {
		pi: binding.pi,
		registeredIdentity: () => binding.registeredIdentities.get(entry.key),
		register: () => publish(binding.registration),
	};
}

export interface McpServiceDirectToolRegistrationOptions {
	readonly previous?: McpSessionRegistration;
	readonly requestOrigin?: (
		entry: McpConnectionEntry,
		caller?: { readonly sessionManager?: object },
	) => McpRequestOrigin;
	readonly bindPresentation?: (ui: ExtensionUIContext) => void;
	readonly refreshActiveSetWhenEmpty?: boolean;
	readonly onRegistered?: (entry: McpConnectionEntry, identity: string) => void;
	readonly isCurrent?: (entry: McpConnectionEntry) => boolean;
	readonly contextRequired?: boolean;
	readonly sessionManager?: object;
	readonly servesSession?: (sessionManager: object | undefined) => boolean;
	readonly publishCurrent?: () => Promise<void>;
	/** The mapped tool names this session registered for one server (server-side tool name -> model name). */
	readonly registeredToolNames?: (server: string) => ReadonlyMap<string, string>;
	/** Activate registered tools by name in this session (search mode promotions). */
	readonly activateTools?: (names: readonly string[]) => void;
	/** This session's active tool names, read now. */
	readonly activeToolNames?: () => readonly string[];
	/** The registered gateway tool name for a proxy-exposed server, when one is registered. */
	readonly proxyGatewayName?: (server: string) => string | undefined;
	/** Apply the Kimi K3 `required`-property rename (senpi#9859). Pass true only for Kimi K3 sessions. */
	readonly isKimiK3?: boolean;
}

export async function registerMcpServiceDirectTools(
	pi: McpToolRegistrar,
	config: ResolvedMcpConfig,
	entries: Iterable<McpConnectionEntry>,
	toolSearchService: ToolSearchService,
	options: McpServiceDirectToolRegistrationOptions = {},
): Promise<McpSessionRegistration | undefined> {
	return await registerDirectMcpTools(
		pi,
		config,
		[...entries].map((entry) => {
			const serverConfig = config.servers[entry.name]?.config;
			const claim = entry.startupCatalogClaim;
			const startupCatalogPending = claim?.ownsRegistration() === true;
			const offeredCatalog =
				entry.credentialsCurrent?.() === false
					? undefined
					: startupCatalogPending
						? claim?.cachedCatalog
						: entry.cachedCatalog;
			const catalogUnconfirmed = offeredCatalog !== undefined && offeredCatalog !== entry.confirmedCatalog;
			let invocation: ReturnType<typeof createMcpInvocationResolver>;
			const currentEntries = (): readonly McpToolCatalogEntry[] => {
				if (
					serverConfig === undefined ||
					entry.credentialsCurrent?.() === false ||
					entry.cachedCatalog === undefined ||
					!entry.cacheRefreshedAfterConnect ||
					entry.catalogGeneration !== entry.connection.generation ||
					entry.connection.state !== "connected"
				) {
					return [];
				}
				return cachedToolsToCatalogEntries(
					entry.name,
					entry.cachedCatalog,
					entry.connection,
					serverConfig.requestTimeoutMs,
					() => connectAndRefreshMcpCatalog(entry, serverConfig),
					{
						agentDir: entry.agentDir,
						artifacts: entry.artifacts,
						ensureFresh: () => entry.authPlan?.refresh?.ensureFresh().then(() => undefined) ?? Promise.resolve(),
						outputGuard: config.settings.outputGuard,
						invocation,
						requestOrigin: (caller) => options.requestOrigin?.(entry, caller),
					},
				);
			};
			invocation = createMcpInvocationResolver({
				owner: entry,
				sink: { logger: entry.logger },
				configuration: entry.configHash,
				contextRequired: options.contextRequired === true,
				sessionManager: options.sessionManager,
				servesSession: options.servesSession,
				isCurrent: () => entry.isCurrent?.() !== false && options.isCurrent?.(entry) !== false,
				seededCatalog: entry.seededCatalog === true,
				listRead: () => entry.cacheRefreshedAfterConnect && entry.catalogGeneration === entry.connection.generation,
				activateTools: options.activateTools,
				ready: async () => {
					if (!(await prepareMcpAuthentication(entry))) return;
					if (entry.isCurrent?.() === false || options.isCurrent?.(entry) === false) return;
					if (entry.credentialsCurrent?.() === false) {
						await entry.onCredentialsChanged?.();
						return;
					}
					await ensureMcpToolCallConnection(entry.connection);
					if (entry.isCurrent?.() === false || options.isCurrent?.(entry) === false) return;
					if (entry.credentialsCurrent?.() === false) {
						await entry.onCredentialsChanged?.();
						return;
					}
					await connectAndRefreshMcpCatalog(entry, serverConfig);
					await entry.startupCatalogClaim?.settled();
					if (entry.isCurrent?.() === false || options.isCurrent?.(entry) === false) return;
					await options.publishCurrent?.();
				},
				current: (tool) => {
					if (serverConfig === undefined) return undefined;
					return computeMcpExposurePolicy(currentEntries(), serverConfig, config.settings).filteredEntries.find(
						(candidate) => candidate.tool === tool,
					);
				},
				visibleTools: () => {
					if (serverConfig === undefined) return [];
					const policy = computeMcpExposurePolicy(currentEntries(), serverConfig, config.settings);
					if (policy.mode === "proxy") {
						const gatewayTool = options.proxyGatewayName?.(entry.name);
						return policy.filteredEntries.map((candidate) => ({
							entry: candidate,
							name: candidate.tool,
							callableNow: true,
							...(gatewayTool === undefined ? {} : { gatewayTool }),
						}));
					}
					const names = options.registeredToolNames?.(entry.name) ?? new Map<string, string>();
					const active = options.activeToolNames === undefined ? undefined : new Set(options.activeToolNames());
					return policy.filteredEntries.map((candidate) => {
						const name = names.get(candidate.tool) ?? candidate.tool;
						return { entry: candidate, name, callableNow: active === undefined ? true : active.has(name) };
					});
				},
			});
			return {
				agentDir: entry.agentDir,
				artifacts: entry.artifacts,
				cachedCatalog: offeredCatalog,
				catalogUnconfirmed,
				startupCatalogPending,
				localCatalogOnly: true,
				invocation,
				requestOrigin: (caller) => options.requestOrigin?.(entry, caller),
				bindPresentation: options.bindPresentation,
				onRegistered: (identity) => options.onRegistered?.(entry, identity),
				connection: entry.connection,
				ensureFresh: () => entry.authPlan?.refresh?.ensureFresh().then(() => undefined) ?? Promise.resolve(),
				ensureCachedToolConnected: () => connectAndRefreshMcpCatalog(entry, serverConfig),
				logger: entry.logger,
				name: entry.name,
			};
		}),
		toolSearchService,
		{
			refreshActiveSetWhenEmpty: options.refreshActiveSetWhenEmpty,
			previous: options.previous,
			isKimiK3: options.isKimiK3,
		},
	);
}
