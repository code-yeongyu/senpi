import { resolve } from "node:path";
import { ConfigReferenceError } from "@earendil-works/pi-ai/utils/config-reference";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { getAgentDir } from "../../../../config.ts";
import { redactResolvedReferenceData } from "../../../config-reference-redaction.ts";
import { getMcpMrtrPresentation } from "../../../mcp-mrtr-presentations.ts";
import type { ExtensionAPI, ExtensionUIContext, SessionShutdownEvent, SessionStartEvent } from "../../types.ts";
import { activationMarkers } from "../tool-search/activation-history.ts";
import { type ParsedActivationMarker, parseActivationMarkers } from "../tool-search/engine/marker.ts";
import {
	getToolSearchService,
	getToolSearchServiceForExtension,
	resetToolSearchServiceForTests,
	ToolSearchService,
} from "../tool-search/service.ts";
import { closePendingAuth } from "./auth/auth-start-listener.ts";
import { mcpCredentialIdentity } from "./auth/catalog-identity.ts";
import { resolveAuthMode } from "./auth/context.ts";
import {
	cachedCatalogNeedsRefresh,
	type McpCachedServerCatalog,
	type McpCatalogCacheFile,
	readMcpCatalogCache,
} from "./catalog-cache.ts";
import { adoptMcpCachedServer, legacyMcpCacheIdentity } from "./catalog-cache-adoption.ts";
import { seedCatalogProblem, seedCatalogToCachedServer, selectServerCatalog } from "./catalog-seed.ts";
import { loadMcpConfig, mergeExtensionMcpServers, visitSpawnableMcpServers } from "./config.ts";
import {
	type McpConfigGeneration,
	mcpConnectionIdentity,
	resolveWantedMcpGenerations,
	type WantedMcpServer,
} from "./config-generation.ts";
import { folderFreeHash } from "./config-identity.ts";
import type { McpServerDeclaredConfig, ResolvedMcpConfig, ResolvedMcpServer } from "./config-schema.ts";
import type { ServerConnection } from "./connection.ts";
import type { ServerConnectionStateChangedEvent } from "./connection-types.ts";
import { type McpLegacyToolName, mapMcpLegacyToolNames } from "./expose/register.ts";
import type { McpSessionRegistration } from "./expose/session.ts";
import type { McpServerExposureStatus } from "./expose/status.ts";
import { cleanupMcpOutputArtifacts, McpOutputArtifacts } from "./guard/output-guard.ts";
import { HostMcpRegistry } from "./host-registry.ts";
import { refreshMcpInstructionsForSession } from "./instructions.ts";
import { createMcpLogger } from "./log.ts";
import { formatMcpToolRenamedHint, noteMcpListAccess, registerMcpListRefreshSource } from "./notifications.ts";
import { type ProjectSkillPolicyOwner, prepareProjectSkillServer } from "./project-skill-policy.ts";
import type { McpRequestOrigin } from "./request-origin.ts";
import { reconnectMcpNow } from "./reconnect.ts";
import type { McpResourceServer } from "./resources.ts";
import { createMcpSessionConnection, disposeEntryConnection } from "./service-connection.ts";
import { catalogConfirmedByConnection } from "./service-types.ts";
import { getMcpServiceExposureStatus } from "./service-exposure.ts";
import { mcpRefreshTarget, registerMcpServiceDirectTools } from "./service-register.ts";
import * as scopes from "./service-scopes.ts";
import { SharedMcpLease } from "./shared-lease.ts";
import { buildMcpServerSnapshot } from "./service-snapshot.ts";
import { refreshMcpToolsOnListChanged, subscribeMcpToolsChanged } from "./service-tools-changed.ts";
import type {
	McpConnectionEntry,
	McpDisposeReason,
	McpServerSnapshot,
	McpServiceSnapshot,
	McpSessionContext,
	McpSessionOptions,
	McpWireAuthStatus,
	McpWireJsonValue,
	McpWireResource,
	McpWireResourceTemplate,
	McpWireServerInfo,
	McpWireStatusServer,
	McpWireStatusSnapshot,
	McpWireTool,
} from "./service-types.ts";
import { isKimiK3Model } from "../prompt-preset/matchers.ts";
import { referenceRefusal, resolveSkillMcpServer, untrustedSkillServerRefusal } from "./skill-server.ts";
import type { SkillServerRegistration } from "./skills.ts";
import {
	MCP_ATTACH_SETTLE_TIMEOUT_MS,
	McpDeferredAttach,
	type McpStartupRaceResult,
	raceMcpStartupConnect,
	shouldRaceMcpStartup,
	waitForMcpStartupRace,
} from "./startup-race.ts";
import { admitProjectServer } from "./project-trust-admission.ts";
import { McpStartupWindows, type StartupWindowRelease } from "./startup-window.ts";
import { safeTimer } from "./wrap.ts";
import type { McpListedTool as ListedTool } from "./tool-contracts.ts";

type ListedResource = Awaited<ReturnType<Client["listResources"]>>["resources"][number];
type ListedResourceTemplate = Awaited<ReturnType<Client["listResourceTemplates"]>>["resourceTemplates"][number];
type McpElicitationUi = Pick<ExtensionUIContext, "input" | "select" | "confirm"> &
	Partial<Pick<ExtensionUIContext, "notify">>;
type McpToolRegistrar = Pick<ExtensionAPI, "getActiveTools" | "setActiveTools" | "registerTool"> &
	Partial<Pick<ExtensionAPI, "events" | "registerRemovedToolHint" | "sessionKind">>;

/** The in-memory catalog an extension's shipped seedCatalog provides, keyed by this connection's identity. */
function seedCatalogFor(
	server: ResolvedMcpServer,
	identity: string,
	credentialIdentity: string | undefined,
): McpCachedServerCatalog | undefined {
	const config = server.config;
	if (server.source !== "extension" || config?.seedCatalog === undefined) return undefined;
	// mergeExtensionMcpServers already refuses an invalid seed; an unvalidated config reaching here
	// falls back to the server's normal behaviour instead of crashing the session.
	if (seedCatalogProblem(config) !== undefined) return undefined;
	return seedCatalogToCachedServer(config.seedCatalog, identity, credentialIdentity);
}

interface McpLegacyToolNameReplay {
	readonly aliases: ReadonlyMap<string, McpLegacyToolName>;
	readonly activate: (names: readonly string[]) => void;
}

/**
 * One live session's binding to the service (#2514): the session's own extension API and
 * tool-search service, resolved per call, and what was registered there. Connections stay
 * shared across bindings; only the binding is per session.
 */
interface McpSessionBinding extends scopes.McpScopedBinding {
	readonly pi: McpToolRegistrar;
	/** Only for a session whose extension load owns no tool-search service (SDK and test hosts). */
	readonly fallbackToolSearch: ToolSearchService | undefined;
	/** True when `fallbackToolSearch` is the process-wide fallback rather than a private one. */
	readonly holdsProcessFallback: boolean;
	/** This session's trust, env and agent dir: they resolve and spawn the servers it declares (senpi#2986). */
	readonly options: McpSessionOptions;
	readonly registeredIdentities: Map<string, string>;
	registration: McpSessionRegistration | undefined;
	/** Where servers of its project's own configuration run apart from another folder's (senpi#9615). */
	readonly projectFolder: string | undefined;
	/** The session's folder and id, read at attach while the context is live: a released session's may be stale. */
	readonly cwd: string;
	readonly sessionId: string | undefined;
}

/** A session's resolved config with the context and options that declared it: its binding, or an attach that bound none. */
type McpConfigOwner = McpSessionBinding | McpUnboundOwner;
/** An attach with no `pi` binds no session, so nothing ever releases it: what holds it holds no released session. */
type McpUnboundOwner = Pick<McpSessionBinding, "config" | "options" | "context" | "cwd" | "projectFolder"> & {
	readonly pi?: undefined;
};

/** What a peer must match to act for a connection in place of the session that declared it (`actsForDeclared`). */
interface McpDeclaredServer {
	readonly name: string;
	readonly configHash: string;
	readonly source: ResolvedMcpServer["source"];
	readonly cwd: string;
	readonly credentialIdentity: string | undefined;
}

/** A server a sync wants a connection for, and the session it is opened for. */
interface McpWantedServer extends WantedMcpServer {
	readonly declarer: McpConfigOwner;
	readonly projectFolder: string | undefined;
}

/** One connection a sync opens: its server and keyed identity, and the session it is opened for. */
interface McpConnectionPlan {
	readonly name: string;
	readonly key: string;
	readonly source: ResolvedMcpServer["source"];
	readonly declared: McpServerDeclaredConfig;
	readonly configHash: string;
	readonly generation: McpConfigGeneration;
	readonly credentialIdentity: string | undefined;
	readonly projectFolder: string | undefined;
	readonly cachedCatalog: McpCachedServerCatalog | undefined;
	/** The declaration shipped a usable seedCatalog, so a lazy remote server has a list from message one. */
	readonly seededCatalog: boolean;
	readonly declarer: McpConfigOwner;
	/** The sync has a binding of its own: only then does its startup connect register the catalog it lands. */
	readonly bound: boolean;
	readonly startupConnects: Promise<void>[] | undefined;
}

export { registerToolsPreservingActiveSet } from "./active-set.ts";

export class McpService {
	#disposed = false;
	#disposeCount = 0;
	#lastDisposeReason: McpDisposeReason | null = null;
	/** The latest attach's mode and session id, never its context: whose inventory a server's state change refreshes. */
	#inventoryTarget: { readonly mode: McpSessionContext["mode"]; readonly sessionId: string | undefined } | null = null;
	#sessionStartCount = 0;
	#lastSessionStartReason: SessionStartEvent["reason"] | null = null;
	#config: ResolvedMcpConfig | null = null;
	#elicitationUiProvider: (() => McpElicitationUi | undefined) | undefined;
	#elicitationUiOwner: object | undefined;
	#mcpInstructions = "";
	/** Each session's own instructions block, built from the servers it declares (senpi#3001). */
	readonly #mcpInstructionsBySession = new Map<string, string>();
	readonly #pendingAuth = new Map<string, import("./auth/oauth-provider.ts").McpOAuthProvider>();
	readonly #interactiveAuthServers = new Set<string>();
	readonly #registrationListeners = new Set<() => void>();
	readonly #serverStateListeners = new Set<(event: ServerConnectionStateChangedEvent) => void>();
	readonly #wireStatusListeners = new Set<McpWireStatusListener>();
	#wireStatusRefreshQueue: Promise<void> = Promise.resolve();
	readonly #startupWindows = new McpStartupWindows();
	#refreshActiveSetWhenNoTools = false;
	readonly #bindings = new Map<object, McpSessionBinding>();
	// Attaches and release re-syncs queued or running: a release defers its dispose until none is left.
	#pendingSyncs = 0;
	// Sessions that quit while their own attach was still queued: that attach starts nothing (#2524 review, senpi#2597).
	readonly #releasedSessions = new WeakSet<object>();
	#deferredDisposeReason: McpDisposeReason | undefined;
	// Releases waiting for the attaches that deferred their dispose: they settle once the last one does.
	readonly #deferredDisposeWaiters: Array<() => void> = [];
	/** Sessions released by a reload that attach again next, by the extension API of the generation that left. */
	readonly #reloadingSessions = new Map<object, string | undefined>();
	readonly #skillServerWarnings = new Set<string>();
	#attachQueue: Promise<void> = Promise.resolve();
	readonly #deferredAttach = new McpDeferredAttach();
	#latestWireStatus: McpWireStatusSnapshot = { servers: [] };
	readonly #wireStatusBySession = new Map<string, McpWireStatusSnapshot>();
	/** By key: two sessions that declare one name with different settings or credentials have a connection each (#9615). */
	readonly #connections = new Map<string, McpConnectionEntry>();
	readonly #outputArtifacts = new McpOutputArtifacts();
	/** Servers whose references failed in the latest sync, by `wantedId`; each is reported, never connected (senpi#3858). */
	readonly #referenceErrors = new Map<string, ConfigReferenceError>();

	readonly #registry: HostMcpRegistry;
	readonly #shareConnections: boolean;
	readonly #servesManySessions: boolean;

	/** `servesManySessions` marks the process-wide service every classic session attaches to. */
	constructor(options: Pick<McpSessionOptions, "mcpRegistry"> & { readonly servesManySessions?: boolean } = {}) {
		this.#registry = options.mcpRegistry ?? new HostMcpRegistry();
		this.#shareConnections = options.mcpRegistry !== undefined;
		this.#servesManySessions = options.servesManySessions === true;
	}

	async attachSession(
		event: SessionStartEvent,
		ctx: McpSessionContext,
		_pi?: McpToolRegistrar,
		options: McpSessionOptions = {},
	): Promise<void> {
		// RPC inventory changes of this session are held from now until the connects this attach starts settle (senpi#4828).
		const windowSessionId = shouldCaptureWireStatus(ctx) ? ctx.sessionManager?.getSessionId?.() : undefined;
		const startupWindow = windowSessionId === undefined ? undefined : this.#startupWindows.open(windowSessionId);
		const startupConnects: Promise<void>[] = [];
		try {
			await this.#attachQueued(event, ctx, _pi, options, startupConnects);
		} finally {
			if (windowSessionId !== undefined && startupWindow !== undefined) {
				void startupWindow
					.close(startupConnects, (release) =>
						this.#refreshWireStatus(windowSessionId, () => this.#statusOwner(windowSessionId), release),
					)
					.catch((error: unknown) => {
						createMcpLogger("service").error("Failed to announce the settled MCP startup inventory", error);
					});
			}
		}
	}

	async #attachQueued(
		event: SessionStartEvent,
		ctx: McpSessionContext,
		_pi: McpToolRegistrar | undefined,
		options: McpSessionOptions,
		startupConnects: Promise<void>[],
	): Promise<void> {
		// Counted from the moment it queues, so a session's release cannot dispose the service
		// under an attach that has not bound yet.
		await this.#queueSync(async () => {
			if (this.#disposed) {
				throw new Error("The MCP service is disposed; attach the session to a live service instead.");
			}
			const sessionId = ctx.sessionManager?.getSessionId?.();
			if (sessionId !== undefined || event.reason === "reload") this.#endReload(sessionId);
			// A session that quit while this attach was queued is gone: it binds nothing, and adopting its config would
			// replace the servers its live peers use, with no re-sync to follow. A deferred dispose still runs after it.
			if (_pi !== undefined && this.#releasedSessions.has(_pi)) return;
			this.#inventoryTarget = { mode: ctx.mode, sessionId };
			this.#skillServerWarnings.clear();
			this.#sessionStartCount += 1;
			this.#lastSessionStartReason = event.reason;
			// Bind the agent dir at attach time: the startup race can background
			// the catalog cache write past this point, and it must land in the
			// directory this attach resolved, never wherever the environment
			// points when the write finally runs.
			const sessionOptions: McpSessionOptions = {
				...options,
				agentDir: options.agentDir ?? getAgentDir(),
				// The cached decision: no project server starts from this config without its own fresh read (`admit`).
				projectTrusted: options.projectTrusted ?? ctx.isProjectTrusted(),
			};
			const config = loadMcpConfig({
				agentDir: sessionOptions.agentDir,
				cwd: ctx.cwd,
				env: sessionOptions.env,
				projectTrusted: sessionOptions.projectTrusted ?? ctx.isProjectTrusted(),
			});
			// An extension handling mcp_servers_change connects the registered servers; connecting them here too
			// would open a second connection per server (senpi#4597).
			if (ctx.extensionConnectsMcpServers?.() !== true) {
				mergeExtensionMcpServers(config, ctx.getRegisteredMcpServers?.() ?? []);
			}
			const previous = _pi === undefined ? undefined : this.#bindings.get(_pi);
			if (
				previous !== undefined &&
				previous.sessionId === ctx.sessionManager?.getSessionId?.() &&
				previous.options.agentDir === sessionOptions.agentDir &&
				previous.options.env === sessionOptions.env &&
				previous.options.projectTrusted === sessionOptions.projectTrusted
			) {
				// Administrative reattaches do not unload this session's skills.
				// Dropping them here can dispose a peer's in-flight reconnect.
				for (const [name, server] of Object.entries(previous.config.servers)) {
					if (server.source === "skill") config.servers[name] ??= server;
				}
			}
			const cwd = resolve(ctx.cwd);
			const owner: McpUnboundOwner = {
				config,
				options: sessionOptions,
				context: ctx,
				cwd,
				// A service of one session has one folder, and its connection keys stay as they were.
				projectFolder: this.#servesManySessions ? cwd : undefined,
			};
			const binding = _pi === undefined ? undefined : this.#bind(_pi, owner);
			const current = this.#effectiveConfig(config);
			this.#config = current;
			await this.#syncFromConfig(current, binding ?? owner, event.reason !== "reload", binding, startupConnects);
			if (binding !== undefined) await this.#registerDirectTools(binding);
			// Replay promotion markers from the (possibly resumed) session history
			// BEFORE the first turn: the request tool snapshot is taken before the
			// per-turn context event fires, so the context-event replay alone lands
			// one turn late. Doing it here puts restored tools on the very first
			// wire payload after a --continue/resume.
			if (binding !== undefined) await this.#rehydrateFromSessionHistory(binding);
			// An unbound attach (no `pi`) still reports its own config; a session released while this attach ran reports
			// nothing, so no snapshot outlives its release.
			if (shouldCaptureWireStatus(ctx)) {
				await this.#refreshWireStatus(ctx.sessionManager?.getSessionId?.(), () =>
					binding === undefined ? owner : this.#bindings.get(binding.pi) === binding ? binding : undefined,
				);
			}
		});
	}

	/**
	 * A further execution scope of the runtime that owns `pi` joins its binding (brain/hand S16c) without a rebind, a
	 * config re-sync or an abort; only its own wire status is published. A `session_start` drops every joined scope.
	 */
	async attachScope(ctx: McpSessionContext, pi: McpToolRegistrar): Promise<void> {
		const binding = this.#bindings.get(pi);
		const sessionId = binding === undefined ? undefined : scopes.joinBindingScope(binding, ctx)?.sessionId;
		if (sessionId !== undefined && shouldCaptureWireStatus(ctx)) await this.refreshWireStatusSnapshot(sessionId);
	}

	/**
	 * Run `body` on the attach queue, so it never interleaves with an attach or another sync, and count it as a pending
	 * sync from the moment it queues: a release that empties the service defers its dispose until it settles instead of
	 * disposing under it. Every attach, release re-sync, credential re-sync and skill attach runs through here.
	 */
	async #queueSync(body: () => Promise<void>): Promise<void> {
		this.#pendingSyncs += 1;
		const run = this.#attachQueue.then(body);
		this.#attachQueue = run.then(
			() => undefined,
			() => undefined,
		);
		try {
			await run;
		} finally {
			this.#pendingSyncs -= 1;
			await this.#disposeIfDeferredAndIdle();
		}
	}

	/** A release that found syncs still pending leaves the dispose to the last of them, once no session is bound. */
	async #disposeIfDeferredAndIdle(): Promise<void> {
		const reason = this.#deferredDisposeReason;
		if (reason === undefined || this.#pendingSyncs > 0) return;
		this.#deferredDisposeReason = undefined;
		// A session that attached meanwhile keeps the service; otherwise the deferred dispose runs now.
		if (this.#isUnused()) await this.dispose(reason);
		for (const settle of this.#deferredDisposeWaiters.splice(0)) settle();
	}

	/**
	 * The config the shared connections follow: `preferred` (the attaching session's) plus every server another live
	 * session declares and `preferred` does not, so a peer's attach never tears down a server a live session still
	 * uses (senpi#2597). A name both declare follows `preferred`, as connections are one per server name — except a
	 * non-enabled entry in `preferred` (such as an untrusted peer's `{ state: "untrusted" }` stub, senpi#6302 / #8334)
	 * never shadows an enabled server declared by another live binding; per-session isolation stays enforced by
	 * `offersConnection()` and `admitProjectServer()`.
	 */
	#effectiveConfig(preferred: ResolvedMcpConfig): ResolvedMcpConfig {
		const servers = { ...preferred.servers };
		for (const binding of this.#liveBindings()) {
			for (const [name, server] of Object.entries(binding.config.servers)) {
				const current = servers[name];
				if (current === undefined || (current.state !== "enabled" && server.state === "enabled")) {
					servers[name] = server;
				}
			}
		}
		return { ...preferred, servers };
	}

	#bind(pi: McpToolRegistrar, owner: McpUnboundOwner): McpSessionBinding {
		const activationRuntime = {
			getActiveTools: () => pi.getActiveTools(),
			setActiveTools: (names: readonly string[]) => pi.setActiveTools([...names]),
		};
		const previous = this.#bindings.get(pi);
		// A session-owned service serves exactly one session: a new attach takes over its binding.
		previous?.lifetime.abort();
		if (!this.#servesManySessions) {
			for (const binding of this.#bindings.values()) binding.lifetime.abort();
			this.#bindings.clear();
		}
		let fallbackToolSearch: ToolSearchService | undefined;
		let holdsProcessFallback = false;
		const sessionToolSearch = getToolSearchServiceForExtension(pi);
		if (sessionToolSearch !== undefined) {
			sessionToolSearch.bindActivationRuntime(activationRuntime);
		} else if (this.#liveBindings().some((other) => other.pi !== pi && other.holdsProcessFallback)) {
			// The process-wide fallback already serves another live session; rebinding it would move that
			// session's activation runtime and catalog hook here, so this session gets its own (#2514).
			fallbackToolSearch = new ToolSearchService({ getAllTools: () => [], ...activationRuntime });
		} else {
			holdsProcessFallback = true;
			try {
				fallbackToolSearch = getToolSearchService();
				fallbackToolSearch.bindActivationRuntime(activationRuntime);
			} catch {
				fallbackToolSearch = getToolSearchService({ getAllTools: () => [], ...activationRuntime });
			}
		}
		const binding: McpSessionBinding = {
			lifetime: new AbortController(),
			presentation: owner.context.ui === undefined ? undefined : getMcpMrtrPresentation(owner.context.ui),
			scopes: new Map(),
			ui: scopes.elicitationUiOf(owner.context),
			pi,
			fallbackToolSearch,
			holdsProcessFallback,
			...owner,
			registeredIdentities: previous?.registeredIdentities ?? new Map(),
			registration: previous?.registration,
			sessionId: owner.context.sessionManager?.getSessionId?.(),
		};
		// Re-inserting keeps the most recent attach last, which is what a caller naming no session gets.
		this.#bindings.delete(pi);
		this.#bindings.set(pi, binding);
		return binding;
	}

	#toolSearchFor(binding: McpSessionBinding): ToolSearchService | undefined {
		return getToolSearchServiceForExtension(binding.pi) ?? binding.fallbackToolSearch;
	}

	/** The session is through its reload. Sessions without an id cannot be told apart, so one ends one such reload. */
	#endReload(sessionId: string | undefined): void {
		for (const [pi, reloading] of this.#reloadingSessions) {
			if (reloading !== sessionId) continue;
			this.#reloadingSessions.delete(pi);
			return;
		}
	}

	/** No session is bound, and none is between the two halves of its reload. */
	#isUnused(): boolean {
		return this.#liveBindings().length === 0 && this.#reloadingSessions.size === 0;
	}

	#liveBindings(): McpSessionBinding[] {
		for (const [pi, binding] of this.#bindings) {
			// A disposed session retires its own tool-search service; its binding goes with it.
			if (getToolSearchServiceForExtension(binding.pi)?.isDisposed === true) {
				binding.lifetime.abort();
				this.#bindings.delete(pi);
			}
		}
		return [...this.#bindings.values()];
	}

	/** The binding of the session that owns `pi`; without one, the most recently attached live session. */
	#bindingFor(pi: object | undefined): McpSessionBinding | undefined {
		return pi === undefined ? this.#liveBindings().at(-1) : this.#bindings.get(pi);
	}

	/**
	 * Release the binding of the session that owns `pi` (#2514). The shared connections keep
	 * serving every other live session; once none is left, `disposeReason` disposes the service
	 * the way that last session's own exit would. A `reloading` session attaches again next, through extensions that
	 * already hold this service, so a peer that quits in between must not dispose it.
	 */
	async releaseSession(
		pi: object,
		disposeReason?: McpDisposeReason,
		options: { readonly sessionId?: string; readonly reloading?: boolean } = {},
	): Promise<void> {
		const released = this.#bindings.get(pi);
		if (options.reloading && released !== undefined) this.#reloadingSessions.set(pi, released.sessionId);
		else {
			this.#reloadingSessions.delete(pi);
			// A reload that built its next extensions can end before they attach: they quit without a binding of their own.
			if (options.sessionId !== undefined) this.#endReload(options.sessionId);
		}
		released?.lifetime.abort();
		this.#bindings.delete(pi);
		if (disposeReason !== undefined) this.#releasedSessions.add(pi);
		// Its UI answers no more forms raised outside a scoped call: that context retires with the session.
		if (this.#elicitationUiOwner === pi) this.setMcpElicitationUiProvider(undefined);
		const live = this.#liveBindings();
		// A released session's status snapshot goes with it, unless a live binding still reports under its session id.
		const releasedId = released?.sessionId;
		if (releasedId !== undefined && !live.some((binding) => binding.sessionId === releasedId)) {
			this.#wireStatusBySession.delete(releasedId);
			this.#mcpInstructionsBySession.delete(releasedId);
			// The id-less read falls back to #latestWireStatus once a single session is live, so rebind it to the
			// remaining session's own snapshot (senpi#3001): without this, the released session's status outlives
			// it whenever the release carries no reason and no re-sync re-captures.
			const remaining = live.at(-1);
			this.#latestWireStatus =
				remaining?.sessionId !== undefined
					? (this.#wireStatusBySession.get(remaining.sessionId) ?? { servers: [] })
					: { servers: [] };
		}
		const latest = live.at(-1);
		if (latest !== undefined) {
			if (released !== undefined && this.#inventoryTarget?.sessionId === released.sessionId)
				this.#inventoryTarget = { mode: latest.context.mode, sessionId: latest.sessionId };
			// Only a session that is gone (quit, or the builtin removed) re-syncs. A reload, new, resume or fork attaches
			// again next, and that attach drops what no live session declares without restarting the servers it keeps.
			// A gone session re-syncs even when an earlier release with no reason already dropped its binding: a reload
			// into a runtime without the builtin shuts the session down first, so its servers would otherwise outlive it.
			if (disposeReason !== undefined) await this.#resyncToLiveSessions();
			return;
		}
		// A session whose attach is still queued has not bound yet but will use this service.
		if (disposeReason === undefined) return;
		if (this.#pendingSyncs === 0) {
			if (this.#isUnused()) await this.dispose(disposeReason);
			return;
		}
		// The release settles only once the pending attaches and re-syncs have, so a caller that awaits it
		// (session shutdown, builtin removal) sees the service disposed, not a dispose scheduled later.
		this.#deferredDisposeReason = disposeReason;
		const settled = new Promise<"settled">((settle) => this.#deferredDisposeWaiters.push(() => settle("settled")));
		const deadlineMs = resolveMcpDeferredDisposeTimeoutMs();
		let timer: NodeJS.Timeout | undefined;
		const outcome = await Promise.race([
			settled,
			new Promise<"timeout">((expire) => {
				timer = safeTimer("deferred-dispose", deadlineMs, () => expire("timeout"), {
					logger: createMcpLogger("service"),
				});
			}),
		]);
		clearTimeout(timer);
		if (outcome === "settled" || this.#deferredDisposeReason === undefined) return;
		// A hung attach must not hold a reload or a quit forever: dispose anyway once the
		// deadline passes, unless a session bound in the meantime, and say so.
		this.#deferredDisposeReason = undefined;
		createMcpLogger("service").warn("MCP attach or re-sync still pending at the dispose deadline; disposing anyway", {
			timeoutMs: deadlineMs,
			reason: disposeReason,
		});
		if (this.#isUnused()) await this.dispose(disposeReason);
		for (const settle of this.#deferredDisposeWaiters.splice(0)) settle();
	}

	/**
	 * After a release, bring the shared connections in line with the sessions still live (senpi#2597): the effective
	 * config of the most recent live binding, with its options, so a server no live session declares is stopped
	 * instead of outliving its session. It runs on the attach queue, never interleaved with an attach's own sync; the
	 * caller awaits it only when no sync of any kind is pending, because a hung attach must not hold a quit. It counts as
	 * a pending sync like an attach, so a release that empties the service defers its dispose until the re-sync settles
	 * instead of disposing under it. A credential change passes `rekey` and re-syncs the current config instead, so it
	 * re-keys that connection and stops nothing; with no live session it syncs as `rekey.owner()`, read when the queued
	 * sync runs, so a session released while it waited never acts here: the connection's declarer while one can act for
	 * it (an unbound attach's), and with none it leaves the re-key to the next attach.
	 */
	async #resyncToLiveSessions(rekey?: { readonly owner: () => McpConfigOwner | undefined }): Promise<void> {
		const awaited = this.#pendingSyncs === 0;
		const settled = this.#queueSync(async () => {
			if (this.#disposed) return;
			const latest = this.#liveBindings().at(-1);
			// A credential re-sync (with `rekey`) re-keys the current config and stops nothing: a session released
			// for a reload still declares its servers in it until its next attach, which keeps them running.
			const config =
				rekey === undefined && latest !== undefined ? this.#effectiveConfig(latest.config) : this.#config;
			const owner = latest ?? rekey?.owner();
			if (config === null || owner === undefined) return;
			// Compared by entry, not key: a connection re-created under its old key retires the offers made against it too.
			const before = new Set(this.#connections.values());
			this.#config = config;
			await this.#syncFromConfig(config, owner, true, latest);
			const unchanged =
				this.#connections.size === before.size &&
				[...this.#connections.values()].every((entry) => before.has(entry));
			if (this.#disposed || latest === undefined || unchanged) return;
			// A replaced connection retires the offers made against it; republish them in every live session.
			for (const live of this.#liveBindings()) {
				await this.#registerDirectTools(live);
				if (this.#disposed) return;
			}
			if (shouldCaptureWireStatus(latest.context)) {
				await this.refreshWireStatusSnapshot(latest.context.sessionManager?.getSessionId?.());
			}
		});
		if (awaited) {
			await settled;
			return;
		}
		settled.catch((error: unknown) => {
			createMcpLogger("service").error("Failed to re-sync MCP servers", error);
		});
	}

	/**
	 * Register skill-declared MCP servers (todo 37). Skill servers are forced
	 * into search mode with no directTools, so their catalogs register with
	 * ZERO active tools until activateSkillMcpTools reveals them. A name
	 * collision with a system-configured server keeps the system config and
	 * returns a warning (system wins). `${VAR}` expansion follows the declaring
	 * skill's trust (skill-server.ts); each trust warning is returned once per session.
	 */
	async attachSkillMcpServers(declared: ReadonlyMap<string, SkillServerRegistration>, pi?: object): Promise<string[]> {
		const binding = this.#bindingFor(pi);
		if (this.#config === null || binding === undefined) return [];
		const config = binding.config;
		const warnings: string[] = [];
		const policyWarnings = new Map<string, string>();
		// The declaring session's own trust and env, never those of whichever session attached last (senpi#2986).
		const projectTrusted = binding.options.projectTrusted ?? binding.context.isProjectTrusted();
		let added = 0;
		for (const [name, decl] of declared) {
			const existing = config.servers[name];
			if (existing !== undefined && existing.source !== "skill") {
				warnings.push(
					`MCP server '${name}' from skill ${decl.sourcePath} collides with the ${existing.source} config; system config wins.`,
				);
				continue;
			}
			const project = decl.provenance === undefined ? decl.scope === "project" : decl.provenance.kind !== "user";
			// A project skill of a project the person has not trusted starts no server at all, whatever it declares and
			// whenever it declared it (senpi#8433): refused here on every turn's re-read, before any resolve or spawn.
			if (project && !projectTrusted) {
				const refusal = untrustedSkillServerRefusal(decl.skillName, name);
				if (!this.#skillServerWarnings.has(refusal)) {
					this.#skillServerWarnings.add(refusal);
					warnings.push(refusal);
				}
				continue;
			}
			// The project environment policy materializes plain strings only, so a project skill server that declares a
			// reference object is refused before any I/O, like an untrusted or remote one (senpi#3858).
			const refused = project
				? referenceRefusal(name, decl.raw, `Skill '${decl.skillName}' MCP server '${name}'`)
				: undefined;
			if (refused !== undefined) {
				if (!this.#skillServerWarnings.has(refused)) {
					this.#skillServerWarnings.add(refused);
					warnings.push(refused);
				}
				continue;
			}
			const policy = project
				? this.#skillPolicyOwner({ binding, name, skillName: decl.skillName, warnings: policyWarnings })
				: undefined;
			const result = policy
				? await prepareProjectSkillServer(name, decl, policy.owner, existing).then(
						(server) => {
							policy.prepared(server);
							return { server, warning: undefined };
						},
						// The skill file can gain a reference between the check above and the policy's re-read.
						(error: unknown) => {
							if (!(error instanceof ConfigReferenceError)) throw error;
							return {
								server: undefined,
								warning: `Skill '${decl.skillName}' MCP server '${name}' skipped: ${error.message}`,
							};
						},
					)
				: resolveSkillMcpServer(name, decl.raw, decl.sourcePath, {
						env: binding.options.env,
						skillName: decl.skillName,
						trusted: decl.scope === "project" || decl.scope === undefined ? projectTrusted : true,
					});
			const { server: resolved, warning } = result;
			if (warning !== undefined && !this.#skillServerWarnings.has(warning)) {
				this.#skillServerWarnings.add(warning);
				warnings.push(warning);
			}
			if (resolved === undefined) continue;
			if (existing !== undefined && existing.configHash === resolved.configHash) continue;
			config.servers[name] = resolved;
			added += 1;
		}
		if (added > 0) {
			// Queued and counted like a re-sync: a release re-sync that runs meanwhile is never undone by servers this
			// sync wanted before it, and a session released or attached again since then starts nothing from this binding.
			await this.#queueSync(async () => {
				if (this.#disposed || !this.#liveBindings().includes(binding)) return;
				this.#config = this.#effectiveConfig(binding.config);
				await this.#syncFromConfig(this.#config, binding, false, binding);
				await this.#registerDirectTools(binding);
				if (shouldCaptureWireStatus(binding.context)) {
					await this.refreshWireStatusSnapshot(binding.context.sessionManager?.getSessionId?.());
				}
			});
		}
		return [...warnings, ...policyWarnings.values()];
	}

	/** Registered searchable catalog (mapped name + server-side tool name),
	 * used by the skills loader to compute activation targets. */
	getTierBSearchable(pi?: object): ReadonlyArray<{ name: string; toolName: string; server: string }> {
		return this.#bindingFor(pi)?.registration?.searchable ?? [];
	}

	/** Connected servers that list prompts (todo 40), for slash registration. */
	getMcpPromptServers(pi?: object): readonly import("./prompts.ts").McpPromptServer[] {
		return this.#bindingFor(pi)?.registration?.promptServers ?? [];
	}

	/** Connected servers that list resources (todo 39), for mention expansion. */
	/** A turn starts with the tool catalogs this session is offered: a list past its `ttlMs` schedules one refresh (D-45). */
	noteMcpTurnStart(pi?: object): void {
		const binding = this.#bindingFor(pi);
		if (binding === undefined) return;
		for (const entry of this.#connections.values()) {
			if (offersConnection(binding, entry)) noteMcpListAccess(entry.connection, ["tools"]);
		}
	}

	getMcpResourceServers(pi?: object): readonly McpResourceServer[] {
		return this.#bindingFor(pi)?.registration?.resourceServers ?? [];
	}

	/** Subscribe to completed catalog registrations. Consumers must inspect the
	 * resulting snapshot because tool, resource, and prompt catalogs can become
	 * available in different startup-race generations. */
	onMcpRegistrationChanged(listener: () => void): () => void {
		this.#registrationListeners.add(listener);
		return () => this.#registrationListeners.delete(listener);
	}

	/**
	 * Await the startup connects the race backgrounded, bounded by `timeoutMs`.
	 * `attachSession` resolves at the race deadline, so code that must OBSERVE the
	 * attach's catalog (tests, and hosts that watch the attach from outside; the
	 * first turn itself awaits the attach promise in `before_agent_start`) calls
	 * this. A `"timeout"` result means some connects are still running.
	 *
	 * An attach (or re-sync) still on the queue has not handed its backgrounded connects over yet, so the queue is
	 * awaited first, within the same budget: an early call must never read an empty pending set as settled (senpi#4027).
	 */
	async whenAttachSettled(timeoutMs = MCP_ATTACH_SETTLE_TIMEOUT_MS): Promise<McpStartupRaceResult> {
		const startedAt = Date.now();
		if ((await waitForMcpStartupRace(this.#attachQueue, timeoutMs)) === "timeout") return "timeout";
		return this.#deferredAttach.wait(Math.max(0, timeoutMs - (Date.now() - startedAt)));
	}

	/**
	 * Subscribe to every server connection's state transitions. A connection's first transition is reported: the
	 * listener is wired when the connection is registered, before its first connect starts. Read `getConnection(name)`
	 * in the same tick as subscribing to observe a connection with no transition still to come.
	 */
	onServerStateChanged(listener: (event: ServerConnectionStateChangedEvent) => void): () => void {
		this.#serverStateListeners.add(listener);
		return () => this.#serverStateListeners.delete(listener);
	}

	/** Subscribe to live MCP inventory transitions for session-scoped hosts. */
	onWireStatusChanged(listener: McpWireStatusListener): () => void {
		this.#wireStatusListeners.add(listener);
		return () => this.#wireStatusListeners.delete(listener);
	}

	/** Refresh and return the current session-owned MCP wire inventory. */
	async refreshWireStatusSnapshot(sessionId?: string): Promise<McpWireStatusSnapshot> {
		// A caller that passes no session id gets no peer data while more than one session is live (senpi#3001);
		// capturing here would store the most recently attached session's status for it to read back.
		if (sessionId === undefined && this.#liveBindings().length > 1) return { servers: [] };
		return this.#refreshWireStatus(sessionId, () => this.#statusOwner(sessionId));
	}

	/** `owner` is resolved when the queued capture runs, so it sees the bindings current at that point. */
	async #refreshWireStatus(
		sessionId: string | undefined,
		owner: () => McpConfigOwner | undefined,
		release?: StartupWindowRelease,
	): Promise<McpWireStatusSnapshot> {
		const refresh = this.#wireStatusRefreshQueue.then(() => this.#captureWireStatus(sessionId, owner, release));
		this.#wireStatusRefreshQueue = refresh.then(
			() => undefined,
			() => undefined,
		);
		await refresh;
		return this.getWireStatusSnapshot(sessionId);
	}

	/** Reveal skill-owned tools (todo 37): activation is effective the next
	 * turn, exactly like an tool_search promotion. Unknown names are ignored. */
	activateSkillMcpTools(names: readonly string[], pi?: object): void {
		this.#bindingFor(pi)?.registration?.activate(names);
	}

	async #rehydrateFromSessionHistory(binding: McpSessionBinding): Promise<void> {
		const manager = binding.context.sessionManager;
		if (!manager) return;
		await this.#toolSearchFor(binding)?.maybeRehydrateFromSessionHistory(manager);
		const legacy = this.#legacyToolNamesToResolve(binding);
		if (legacy === undefined) return;
		const promotions = manager.reduceHistory
			? await manager.reduceHistory(activationMarkers)
			: (await manager.getEntries()).reduce(activationMarkers.add, activationMarkers.initial());
		activateLegacyMcpToolNames(legacy, promotions.values());
	}

	/** Registrations whose pre-D-42 tool names were already resolved: once per registration generation. */
	readonly #legacyNameScans = new WeakSet<object>();

	/**
	 * D-42 renamed tools whose old name held `...`. On a registration's first replay, a call under an old name is
	 * answered with the new one and the replay gets the old names to activate their current tools.
	 */
	#legacyToolNamesToResolve(binding: McpSessionBinding): McpLegacyToolNameReplay | undefined {
		const registration = binding.registration;
		if (registration === undefined || this.#legacyNameScans.has(registration)) return undefined;
		this.#legacyNameScans.add(registration);
		const aliases = mapMcpLegacyToolNames(registration.searchable);
		if (aliases.size === 0) return undefined;
		for (const [legacy, { current }] of aliases)
			binding.pi.registerRemovedToolHint?.(legacy, formatMcpToolRenamedHint(current));
		return { aliases, activate: (names) => registration.activate(names) };
	}

	/**
	 * A session's own service ends with it for every reason: a replacement loads a service of its own, so an old one
	 * left in the connection registry would keep its whole session (senpi#9878). The shared one outlives a replacement.
	 */
	async handleSessionShutdown(event: SessionShutdownEvent): Promise<void> {
		const replaced = event.reason !== "quit" && event.reason !== "reload";
		if (this.#servesManySessions && replaced) return;
		await this.dispose(event.reason);
	}

	async dispose(reason: McpDisposeReason): Promise<void> {
		if (this.#disposed) return;
		this.#disposed = true;
		this.#disposeCount += 1;
		this.#lastDisposeReason = reason;
		for (const binding of this.#bindings.values()) binding.lifetime.abort();
		this.#bindings.clear();
		this.#reloadingSessions.clear();
		this.#inventoryTarget = null;
		this.#config = null;
		this.setMcpElicitationUiProvider(undefined);
		this.#mcpInstructions = "";
		this.#mcpInstructionsBySession.clear();
		await closePendingAuth(this.#pendingAuth);
		this.#interactiveAuthServers.clear();
		this.#registrationListeners.clear();
		this.#wireStatusListeners.clear();
		this.#startupWindows.clear();
		this.#wireStatusBySession.clear();
		this.#latestWireStatus = { servers: [] };
		const entries = [...this.#connections.values()];
		this.#connections.clear();
		// Quitting is senpi's own exit: servers get the short shutdown stages, not the full stdin-close grace.
		const mode = reason === "quit" ? "exit" : "graceful";
		await Promise.all(entries.map((entry) => disposeEntryConnection(entry, this.#registry, this, mode)));
		// Cancel transports first, then let their background continuations release any catalog locks.
		await this.whenAttachSettled(resolveMcpDeferredDisposeTimeoutMs());
		await cleanupMcpOutputArtifacts(this.#outputArtifacts);
	}

	getMcpOutputArtifacts(): McpOutputArtifacts {
		return this.#outputArtifacts;
	}

	isDisposed(): boolean {
		return this.#disposed;
	}

	/** With `pi`, the connection that session declares, never a peer's of the same name (#9615). */
	getConnection(name: string, pi?: object): ServerConnection | undefined {
		const entry = this.#entryFor(name, this.#callerOf(pi));
		return entry?.credentialsCurrent?.() === false ? undefined : entry?.connection;
	}

	async reconnectServer(name: string, pi?: object): Promise<void> {
		// senpi#6538: a credentials re-key (another holder's refresh rotated the grant) retires the connection a manual
		// reconnect acts on, and a reconnect on a retired connection returns quietly. Re-key first, let every re-key already
		// queued land, then reconnect the connection that is current.
		const stale = this.#entryFor(name, this.#callerOf(pi));
		if (stale?.credentialsCurrent?.() === false) await stale.onCredentialsChanged?.();
		await this.#attachQueue;
		// A service disposed while the re-key landed reconnects nothing.
		if (this.#disposed) return;
		const entry = this.#entryFor(name, this.#callerOf(pi));
		if (entry === undefined) throw new Error(`Unknown MCP server: ${name || "<missing>"}`);
		if (await entry.generationChanged?.()) {
			await entry.onCredentialsChanged?.();
			return;
		}
		// senpi#7655 review: the connection that was current all along takes the same path as a re-keyed one, so a re-key
		// or a removal that lands during its reconnect is followed and reported, never answered with the retired state.
		await this.#reconnectCurrent(entry, () => this.#entryFor(name, this.#callerOf(pi)));
	}

	/**
	 * Reconnects the server's current connection. A connection a credentials re-key just built runs its own startup
	 * connect, and that connect publishes the sessions'
	 * tools once its catalog lands. Its catalog read holds only while the connection's generation is unchanged, so
	 * reconnecting it now renews the transport under that read: the catalog is dropped and the sessions keep the offers
	 * of the retired connection, which refuse every call (senpi#2597 regression 2514). Let the startup connect settle and
	 * publish first, then reconnect: the reconnect still applies the saved-sign-in rule the startup connect does not
	 * (senpi#6538), so a manual reconnect reports needs_auth. That startup connect may itself meet a rotated grant and
	 * re-key again; follow the connection that is current, up to a bound, and reconnect it only once it is settled and
	 * current. A re-key can also land during that reconnect and retire the connection it acts on (senpi#7650 review L1);
	 * that outcome describes a retired connection, so follow the current one again. Past the bound the reconnect throws,
	 * naming the way back, instead of acting on a moving target.
	 */
	async #reconnectCurrent(start: McpConnectionEntry, current: () => McpConnectionEntry | undefined): Promise<void> {
		let entry = start;
		for (let hop = 1; ; hop++) {
			await entry.startupCatalogClaim?.settled().catch(() => undefined);
			await this.#attachQueue;
			if (this.#disposed) return;
			let next = current();
			if (next === undefined) throw noLongerConfigured(entry.name);
			if (next === entry) {
				let failure: unknown;
				try {
					await reconnectMcpNow(entry.connection);
				} catch (error) {
					failure = error;
				}
				await this.#attachQueue;
				if (this.#disposed) return;
				next = current();
				// senpi#7653: a server removed from the config while it reconnected has nothing left to reconnect; say so
				// instead of resolving quietly or reporting the retired connection's state.
				if (next === undefined) throw noLongerConfigured(entry.name);
				if (next === entry) {
					if (failure !== undefined) throw failure;
					return;
				}
			}
			// senpi#7648: past the bound, reconnecting would act on a connection whose startup has not settled (or that the
			// next re-key retires) and could resolve quietly; say what happened and name the way back instead.
			if (hop >= MAX_REKEY_HOPS) {
				throw new Error(
					`MCP server ${entry.name} kept re-keying its credentials during the reconnect (${hop} times in a row); run /mcp reconnect ${entry.name} again.`,
				);
			}
			entry = next;
		}
	}

	/**
	 * The lifecycle-only server snapshots. With a session id, only the servers that session declares (senpi#3001): a
	 * caller that can name its session gets no peer data. Without one, the merged config of all live sessions.
	 */
	getServerSnapshots(sessionId?: string): McpServerSnapshot[] {
		if (sessionId !== undefined) return this.#serversOf(this.#statusOwner(sessionId));
		const names = new Set<string>(Object.keys(this.#config?.servers ?? {}));
		for (const entry of this.#connections.values()) names.add(entry.name);
		return [...names]
			.sort()
			.map((name) => this.#serverSnapshot(name, this.#config?.servers[name], this.#entryFor(name)));
	}

	/** What `/mcp` and its manager show and act on: the servers the session of `pi` declares, never a peer's (senpi#3001). */
	getOwnServerSnapshots(pi: object): McpServerSnapshot[] {
		const binding = this.#bindings.get(pi);
		if (binding !== undefined) return this.#serversOf(binding);
		return this.#servesPeers() ? [] : this.getServerSnapshots();
	}

	/** More than one session is live: a caller without a binding gets no server, since each could be a peer's (#6169). */
	#servesPeers(): boolean {
		return this.#liveBindings().length > 1;
	}

	#serversOf(owner: McpConfigOwner | undefined): McpServerSnapshot[] {
		if (owner === undefined) return [];
		return Object.keys(owner.config.servers)
			.sort()
			.map((name) => this.#serverSnapshot(name, owner.config.servers[name], this.#entryFor(name, owner)));
	}

	getLogLines(name: string, maxLines: number, pi?: object): string[] {
		const lines = this.#entryFor(name, this.#callerOf(pi))?.logger.getRingBuffer() ?? [];
		return lines.slice(Math.max(0, lines.length - maxLines));
	}

	async getServerExposureStatus(name: string, pi?: object): Promise<McpServerExposureStatus> {
		const owner = this.#callerOf(pi);
		return await getMcpServiceExposureStatus(name, owner?.config ?? this.#config, this.#entryFor(name, owner));
	}

	recordCall(name: string, elapsedMs: number, failed: boolean, pi?: object): void {
		const entry = this.#entryFor(name, this.#callerOf(pi));
		if (entry === undefined) return;
		entry.counters.callCount += 1;
		entry.counters.totalLatencyMs += elapsedMs;
		if (failed) entry.counters.errorCount += 1;
	}

	getSnapshot(): McpServiceSnapshot {
		return {
			disposed: this.#disposed,
			disposeCount: this.#disposeCount,
			lastDisposeReason: this.#lastDisposeReason,
			sessionStartCount: this.#sessionStartCount,
			lastSessionStartReason: this.#lastSessionStartReason,
			hasSessionContext: this.#inventoryTarget !== null,
			connectionCount: this.#connections.size,
		};
	}

	/**
	 * Return the attach-time inventory captured for one session. This is the
	 * handoff consumed by RPC's session-owned adapter; it deliberately
	 * does not expose or derive from the lifecycle-only server snapshots.
	 * A caller that passes no session id gets no peer data while more than
	 * one session is live (senpi#3001): with a single live session the stored
	 * snapshot is that session's own, so the id-less read keeps working.
	 */
	getWireStatusSnapshot(sessionId?: string): McpWireStatusSnapshot {
		if (sessionId === undefined && this.#liveBindings().length > 1) return { servers: [] };
		return sessionId === undefined
			? this.#latestWireStatus
			: (this.#wireStatusBySession.get(sessionId) ?? { servers: [] });
	}

	/**
	 * Every server a connection is wanted for: those of `config`, then those of each live session that differ from them in
	 * settings or credentials (#9615). Each has a declarer: `owner` (the attaching session) when it declares the server,
	 * otherwise a live session that does, so one session's trust, env and credentials never decide another's (senpi#2986).
	 */
	#wantedServers(config: ResolvedMcpConfig, owner: McpConfigOwner): Map<string, McpWantedServer> {
		const wanted = new Map<string, McpWantedServer>();
		const want = (name: string, server: ResolvedMcpServer, declared: McpConfigOwner | undefined): void => {
			const declarer = declared ?? owner;
			// With no session to ask, as while its session reloads, it stays where it runs.
			const running = declared === undefined ? this.#entryRunning(name, server) : undefined;
			const projectFolder = running === undefined ? wantedFolder(server, declarer) : running.projectFolder;
			const id = [...wantedIdentity(name, server, declarer), projectFolder ?? ""].join("\0");
			if (!wanted.has(id)) wanted.set(id, { name, server, declarer, projectFolder, scope: declarer.options });
		};
		const live = this.#liveBindings();
		visitSpawnableMcpServers(config, (name, server) => {
			want(
				name,
				server,
				[owner, ...live].find((peer) => declares(peer.config, name, server.configHash)),
			);
		});
		for (const peer of live) {
			visitSpawnableMcpServers(peer.config, (name, server) => want(name, server, peer));
		}
		return wanted;
	}

	/** Bring the connections in line with `config` and the live sessions: one for each of `#wantedServers`. */
	async #syncFromConfig(
		config: ResolvedMcpConfig,
		owner: McpConfigOwner,
		useCache: boolean,
		binding: McpSessionBinding | undefined,
		startupConnects?: Promise<void>[],
	): Promise<void> {
		const hadConnectionsBeforeSync = this.#connections.size > 0;
		this.#refreshActiveSetWhenNoTools = Object.keys(config.servers).length > 0 || hadConnectionsBeforeSync;
		const wanted = this.#wantedServers(config, owner);
		// The catalog caches are read first, as the sync's first await: resolving the generations (which may read
		// referenced files) comes after, so a release landing meanwhile still finds the cache read under way.
		const declarers = [...wanted.values()].map(({ declarer }) => declarer);
		const agentDirs = new Set([owner, ...declarers].map((declarer) => declarer.options.agentDir));
		const caches = new Map<string | undefined, McpCatalogCacheFile>();
		for (const agentDir of agentDirs) {
			caches.set(agentDir, await readMcpCatalogCache(agentDir));
			// A dispose that landed during an await closed every connection; one created now would never be closed.
			if (this.#disposed) return;
		}
		const generations = await resolveWantedMcpGenerations(wanted, this.#referenceErrors);
		if (this.#disposed) return;
		const plans = new Map<
			string,
			McpWantedServer & { readonly generation: McpConfigGeneration; readonly identity: string }
		>();
		for (const [id, server] of wanted) {
			const generation = generations.get(id);
			if (server.server.configHash === undefined || generation === undefined) continue;
			const identity = mcpConnectionIdentity(server.server.configHash, generation.configHash);
			const folder = server.projectFolder === undefined ? "" : `\0${server.projectFolder}`;
			plans.set(`${server.name}\0${identity}\0${credentialIdentityOf(server) ?? "unknown"}${folder}`, {
				...server,
				generation,
				identity,
			});
		}
		const disposals: Promise<void>[] = [];
		for (const entry of this.#connections.values()) {
			// A connection whose credentials went stale is re-created with its declarer's options, never kept under an
			// unchanged key: kept, it would refuse every session sharing it until the service is disposed.
			if (plans.has(entry.key) && entry.credentialsCurrent?.() !== false) continue;
			this.#connections.delete(entry.key);
			disposals.push(disposeEntryConnection(entry, this.#registry, this));
		}
		await Promise.all(disposals);
		if (this.#disposed) return;

		const connects: Promise<void>[] = [];
		for (const [key, plan] of plans) {
			const { name, server, declarer, generation, identity, projectFolder } = plan;
			if (server.config === undefined || server.configHash === undefined) continue;
			const options = declarer.options;
			const cache = caches.get(options.agentDir);
			const credentialIdentity = credentialIdentityOf(plan);
			const savedCatalog =
				useCache && credentialIdentity !== undefined && cache !== undefined
					? await adoptMcpCachedServer({
							cache,
							agentDir: options.agentDir,
							serverName: name,
							current: {
								configHash: identity,
								folderFreeHash: folderFreeHash(generation.config, identity, options.agentDir),
								credentialIdentity,
							},
							legacy: () => legacyMcpCacheIdentity(generation.config, name, options),
						})
					: undefined;
			const seedCatalog = seedCatalogFor(server, identity, credentialIdentity);
			const cachedCatalog = selectServerCatalog(savedCatalog, seedCatalog);
			if (this.#disposed) return;
			const existing = this.#connections.get(key);
			if (existing !== undefined) {
				// An extension reload can ship a newer seed while this server has never connected: reselect the
				// served list and let the attaching session's registration publish it. A live-confirmed entry
				// (or one mid-connect) is left alone.
				if (
					catalogConfirmedByConnection(existing) ||
					existing.connection.state !== "idle" ||
					existing.startupCatalogClaim !== undefined
				) {
					continue;
				}
				if (cachedCatalog === undefined && existing.seededCatalog === true) {
					// The seed is gone and no list is left to serve: drop the idle seeded entry so the normal
					// non-seeded path below decides whether to connect.
					this.#connections.delete(key);
					await disposeEntryConnection(existing, this.#registry, this);
					if (this.#disposed) return;
				} else {
					if (cachedCatalog !== undefined && cachedCatalog !== existing.cachedCatalog) {
						existing.cachedCatalog = cachedCatalog;
						existing.confirmedCatalog = undefined;
						existing.seededCatalog = seedCatalog !== undefined;
						existing.knownToolNames = undefined;
						existing.lastListChangedDelta = undefined;
					}
					continue;
				}
			}
			const connect = this.#startConnection({
				name,
				key,
				source: server.source,
				declared: server.config,
				configHash: server.configHash,
				generation,
				credentialIdentity,
				projectFolder,
				cachedCatalog,
				seededCatalog: seedCatalog !== undefined,
				declarer,
				bound: binding !== undefined,
				startupConnects,
			});
			if (connect !== undefined) connects.push(connect);
		}
		await Promise.all(connects);
	}

	/**
	 * Open, register and wire one server's connection for `plan.declarer`, and start its startup connect when it races.
	 * What the connection keeps (credential check, re-key, trust admission, form readiness, reconnect, the startup race)
	 * closes over values and `#liveDeclarer`, never over the sync: a closure made in `#syncFromConfig` shares its context,
	 * and with it every session that sync saw, for as long as the connection lives (senpi#9148).
	 */
	#startConnection(plan: McpConnectionPlan): Promise<void> | undefined {
		const { name, declared, credentialIdentity, startupConnects } = plan;
		const { agentDir, env } = plan.declarer.options;
		const identity: McpDeclaredServer = {
			name,
			configHash: plan.configHash,
			source: plan.source,
			cwd: plan.declarer.cwd,
			credentialIdentity,
		};
		const declarer = this.#liveDeclarer(plan.declarer, () => identity);
		const entry = createMcpSessionConnection({
			registry: this.#registry,
			share: this.#shareConnections,
			worker:
				plan.declarer.pi?.sessionKind === "worker" && (plan.source === "global" || plan.source === "extension"),
			owner: this,
			key: plan.key,
			name,
			configHash: plan.configHash,
			generation: plan.generation,
			declared,
			credentialIdentity,
			...(plan.projectFolder === undefined ? {} : { projectFolder: plan.projectFolder }),
			credentialsCurrent: () => mcpCredentialIdentity(declared, name, agentDir, env) === credentialIdentity,
			// Re-key from the current live state, never the config this sync saw: any attach, release or skill attach
			// may have replaced `#config` since, and an OAuth token refresh still has to reach this connection.
			onCredentialsChanged: async () => {
				if (this.#disposed || !this.#isCurrent(entry)) return;
				await this.#resyncToLiveSessions({ owner: declarer });
			},
			session: plan.declarer.options,
			admit:
				plan.source === "project" || plan.source === "claude"
					? () => admitProjectServer(name, declarer()?.context)
					: undefined,
			elicitationEnabled: plan.declarer.context.mode !== "print" && plan.declarer.context.mode !== "json",
			cwd: identity.cwd,
			ui: scopes.declarerFormsProvider(
				plan.declarer.pi === undefined ? { ui: plan.declarer.context.ui } : { binding: plan.declarer },
				() => this.getMcpElicitationUi(),
			),
			artifacts: this.#outputArtifacts,
			shouldReconnect: (current) =>
				!this.#disposed &&
				this.#isCurrent(current) &&
				[this.#config, ...this.#liveBindings().map((binding) => binding.config)].some(
					(config) => config?.servers[name]?.state === "enabled" && declares(config, name, current.configHash),
				),
		});
		entry.cachedCatalog = plan.cachedCatalog;
		entry.seededCatalog = plan.seededCatalog;
		this.#connections.set(plan.key, entry);
		this.#wireListChanged(entry);
		// Every startup connect is bounded by the startup race and continues in
		// the background past the deadline (eager/keep-alive always; a cold lazy
		// server that has no cached catalog also races so a slow/wedged server
		// never gates attachSession -> before_agent_start -> the first turn).
		// A fresh cached lazy server connects only on demand, unless that catalog has
		// no tools: no call could ever trigger the connect. An aged matching
		// catalog remains usable while its background refresh runs.
		// A seeded lazy remote server does not connect at launch, prewarm or
		// session open at all: the seed or the saved list serves until a tool call.
		if (declared.lifecycle === "lazy" && declared.type === "http" && plan.seededCatalog) {
			return undefined;
		}
		const cached = plan.cachedCatalog;
		if (
			!shouldRaceMcpStartup(declared.lifecycle) &&
			cached !== undefined &&
			cached.tools.length > 0 &&
			!cachedCatalogNeedsRefresh(cached)
		) {
			return undefined;
		}
		return raceMcpStartupConnect({
			entry,
			bound: plan.bound,
			registerDirectTools: async () => {
				// The catalog is shared, so it lands in every live session, not only the one that
				// started the connect (#2514). One session's failure must not starve the others:
				// each registers on its own, and the failures are reported together afterwards.
				const failures: unknown[] = [];
				for (const live of this.#liveBindings()) {
					try {
						await this.#registerDirectTools(live);
						// A raced attach ran its history replay before this catalog
						// existed; replay now so restored tools still land on the
						// first turn's payload (idempotent: already-active names skip).
						await this.#rehydrateFromSessionHistory(live);
					} catch (error) {
						failures.push(error);
					}
				}
				// The session instructions block was likewise captured at attach
				// time, before this server connected; rebuild it so the first
				// turn carries this server's instructions after a raced connect.
				this.#refreshAllMcpInstructions();
				if (failures.length > 0) {
					throw new AggregateError(
						failures,
						`MCP ${name} catalog failed to register in ${failures.length} session(s)`,
					);
				}
			},
			serverConfig: declared,
			// A later attach does not supersede this catalog: it registers in every live session. Skip it only
			// once the service is gone or this connection was replaced (#2524 review).
			shouldRefreshTools: () => !this.#disposed && this.#isCurrent(entry),
			deadlineMs: 0,
			onDeferred: (settled) => {
				this.#deferredAttach.track(settled);
				startupConnects?.push(settled);
			},
		});
	}

	#wireListChanged(entry: McpConnectionEntry): void {
		const sink = { logger: { error: (message: string, data?: unknown) => entry.logger.error(message, data) } };
		entry.disposeListChanged = subscribeMcpToolsChanged(
			entry,
			(connectOnly) => this.#handleServerToolsChanged(entry, connectOnly),
			sink,
		);
		registerMcpListRefreshSource(entry.connection, {
			catalog: () => (entry.credentialsCurrent?.() === false ? undefined : entry.cachedCatalog),
			refresh: (reason) => {
				// Only a live connection can re-list; a shared catalog is re-listed once for every session sharing it.
				if (entry.connection.state !== "connected") return;
				entry.logger.debug("MCP list refresh requested", { reason });
				const connection =
					entry.connection instanceof SharedMcpLease ? entry.connection.shared.connection : entry.connection;
				connection.markToolsChanged();
			},
		});
		const unsubscribeState = entry.connection.onStateChange((event) => {
			for (const listener of this.#serverStateListeners) listener(event);
			const target = this.#inventoryTarget;
			if (target?.mode !== "rpc") return;
			void this.refreshWireStatusSnapshot(target.sessionId).catch((error: unknown) => {
				entry.logger.error("Failed to refresh MCP control inventory", error);
			});
		});
		entry.disposeWireStatus = unsubscribeState;
	}

	async #handleServerToolsChanged(entry: McpConnectionEntry, connectOnly: boolean): Promise<void> {
		const config = this.#liveBindings().find((binding) => offersConnection(binding, entry))?.config ?? this.#config;
		if (config === null || this.#liveBindings().length === 0) return;
		// Resolved when the refresh registers, not when it starts: a session that attaches while the
		// refresh is still listing tools must receive the refreshed catalog too.
		const targets = () =>
			this.#liveBindings()
				.filter((binding) => offersConnection(binding, entry))
				.map((binding) =>
					mcpRefreshTarget(binding, entry, (previous) => this.#registerDirectTools(binding, previous)),
				);
		await refreshMcpToolsOnListChanged(entry, targets, config, connectOnly);
	}

	async #registerDirectTools(binding: McpSessionBinding, previous?: McpSessionRegistration): Promise<void> {
		if (this.#disposed) return;
		const config = binding.config;
		const toolSearchService = this.#toolSearchFor(binding);
		if (toolSearchService === undefined) return;
		binding.registration = await registerMcpServiceDirectTools(
			binding.pi,
			config,
			// Only the connections this session's own config declares and its own credentials match; a peer's config or
			// credentials never decide its tools.
			[...this.#connections.values()].filter((entry) => offersConnection(binding, entry)),
			toolSearchService,
			{
				previous,
				refreshActiveSetWhenEmpty: this.#refreshActiveSetWhenNoTools,
				onRegistered: (entry, identity) => binding.registeredIdentities.set(entry.key, identity),
				contextRequired: binding.context.mode !== undefined,
				sessionManager: binding.context.sessionManager,
				isKimiK3: binding.context.model !== undefined && isKimiK3Model(binding.context.model),
				servesSession: (sessionManager) => scopes.bindingServesScope(binding, sessionManager),
				requestOrigin: (entry, caller) => this.#requestOrigin(binding, entry, caller),
				bindPresentation: (ui) => this.bindMcpMrtrPresentation(binding.pi, ui),
				activateTools: (names) => {
					if (this.#bindings.get(binding.pi) === binding) binding.registration?.activate(names);
				},
				activeToolNames: () => binding.pi.getActiveTools(),
				proxyGatewayName: (server) => {
					for (const [entries, name] of binding.registration?.gateways ?? []) {
						if (entries[0]?.server === server) return name;
					}
					return undefined;
				},
				registeredToolNames: (server) =>
					new Map(
						(binding.registration?.searchable ?? [])
							.filter((tool) => tool.server === server)
							.map((tool) => [tool.toolName, tool.name] as const),
					),
				// A new attach of this session replaces its binding (and with it its config); a peer's attach does not.
				isCurrent: (entry) =>
					!this.#disposed && this.#bindings.get(binding.pi) === binding && this.#isCurrent(entry),
				publishCurrent: async () => {
					if (this.#bindings.get(binding.pi) === binding) await this.#registerDirectTools(binding);
				},
			},
		);
		const ctx = binding.context;
		if (ctx.mode === "rpc") {
			await this.refreshWireStatusSnapshot(ctx.sessionManager?.getSessionId?.());
		}
		for (const listener of this.#registrationListeners) listener();
	}

	/** Route compatibility callers through the shared ownership-aware scanner. */
	rehydrateActiveToolsFromHistory(messages: readonly unknown[], pi?: object): string[] {
		return this.maybeRehydrateFromHistory(messages, pi);
	}

	/** Shared service memoization keeps this scan once-per-catalog-generation. */
	maybeRehydrateFromHistory(messages: readonly unknown[], pi?: object): string[] {
		const binding = this.#bindingFor(pi);
		if (binding === undefined) return [];
		const restored = this.#toolSearchFor(binding)?.maybeRehydrateFromHistory(messages) ?? [];
		const legacy = this.#legacyToolNamesToResolve(binding);
		if (legacy === undefined) return restored;
		return [
			...new Set([...restored, ...activateLegacyMcpToolNames(legacy, parseActivationMarkers(messages))]),
		].sort();
	}

	#serverSnapshot(
		name: string,
		server: ResolvedMcpServer | undefined,
		entry: McpConnectionEntry | undefined,
	): McpServerSnapshot {
		const config = server?.config;
		const connection = entry?.credentialsCurrent?.() === false ? undefined : entry?.connection;
		connection?.refreshCapturedDiagnostics();
		const snapshot = buildMcpServerSnapshot(name, server, connection, entry);
		const referenceError =
			entry !== undefined || server === undefined
				? undefined
				: [...this.#referenceErrors].find(([id]) => id.startsWith(`${name}\0${server.configHash}\0`))?.[1];
		if (referenceError !== undefined)
			return redactResolvedReferenceData({
				...snapshot,
				lifecycleState: "degraded",
				lastError: referenceError.message,
			});
		if (
			config !== undefined &&
			entry?.connection.state === "needs_auth" &&
			mcpCredentialIdentity(config, name, entry.agentDir, entry.env) === undefined
		) {
			return redactResolvedReferenceData({
				...snapshot,
				lifecycleState: "needs_auth",
				lastError: entry.connection.lastError?.message ?? null,
			});
		}
		return snapshot;
	}

	/**
	 * The config a session's status reports: its own binding's, found by session id (senpi#2597). The merged config
	 * decides only which connections live; a session's status lists only the servers it declares. Without a session
	 * id, the most recently attached live session's.
	 */
	#statusOwner(sessionId: string | undefined): McpConfigOwner | undefined {
		const live = this.#liveBindings();
		if (sessionId === undefined) return live.at(-1);
		return (
			live.findLast((binding) => binding.context.sessionManager?.getSessionId?.() === sessionId) ??
			// A further scope of a runtime reports the binding that serves it: one runtime declares one set of servers.
			live.findLast((binding) => scopes.bindingServesScopeSession(binding, sessionId))
		);
	}

	/** A `release` (a closing startup window) is announced even when unchanged; otherwise an open window holds it. */
	async #captureWireStatus(
		sessionId: string | undefined,
		resolveOwner: () => McpConfigOwner | undefined,
		release?: StartupWindowRelease,
	): Promise<void> {
		const owner = resolveOwner();
		if (this.#config === null || owner === undefined) return;
		const servers = await Promise.all(
			Object.keys(owner.config.servers)
				.sort()
				.map((name) => this.#captureWireStatusServer(name, owner)),
		);
		// A session released while its servers were captured reports nothing: its release already dropped its status.
		if (resolveOwner() === undefined) return;
		const snapshot: McpWireStatusSnapshot = redactResolvedReferenceData({ servers });
		const previous = this.getWireStatusSnapshot(sessionId);
		this.#latestWireStatus = snapshot;
		if (sessionId !== undefined) this.#wireStatusBySession.set(sessionId, snapshot);
		if (release === undefined && JSON.stringify(previous) === JSON.stringify(snapshot)) return;
		if (release === undefined && this.#startupWindows.hold(sessionId)) return;
		const startupSettled = release === "startup-settled";
		for (const listener of this.#wireStatusListeners) listener(sessionId, snapshot, startupSettled);
	}

	/** Only a connection resolving `owner`'s own credentials counts: a peer's catalog and login never show in its status. */
	async #captureWireStatusServer(name: string, owner: McpConfigOwner): Promise<McpWireStatusServer> {
		const server = owner.config.servers[name];
		const entry = this.#entryFor(name, owner);
		const connection = entry?.credentialsCurrent?.() === false ? undefined : entry?.connection;
		const connected = connection?.state === "connected";
		const diagnostic = this.#serverSnapshot(name, server, entry);
		const cached = entry?.credentialsCurrent?.() === false ? undefined : entry?.cachedCatalog;
		const tools = cached?.tools ?? [];
		const resources = cached?.resources ?? [];
		const resourceTemplates = cached?.resourceTemplates ?? [];
		let serverInfo: McpWireServerInfo | null = null;

		if (connected && connection !== undefined) {
			const client = connection.client;
			const version = client.getServerVersion();
			if (version !== undefined) serverInfo = mapWireServerInfo(version);
		}

		return {
			name,
			serverInfo,
			...(diagnostic.lastError === null ? {} : { lastError: diagnostic.lastError }),
			tools: tools.map(mapWireTool),
			resources: resources.map(mapWireResource),
			resourceTemplates: resourceTemplates.map(mapWireResourceTemplate),
			authStatus: wireAuthStatus(
				entry,
				server,
				entry === undefined ? owner.options : { agentDir: entry.agentDir, env: entry.env },
			),
			...(connection?.state === undefined && server?.state === undefined
				? {}
				: {
						status:
							!connected && diagnostic.lifecycleState === "needs_auth"
								? "needs_auth"
								: entry === undefined && diagnostic.lifecycleState === "degraded"
									? "degraded"
									: entry?.startupCatalogClaim?.ownsRegistration()
										? "connecting"
										: (connection?.state ?? server?.state),
					}),
		};
	}

	/** The connection of `name` that `owner` declares with its own credentials; without an owner, the merged config's. */
	#entryFor(name: string, owner?: McpConfigOwner): McpConnectionEntry | undefined {
		const named = [...this.#connections.values()].filter((entry) => entry.name === name);
		if (owner !== undefined) return named.find((entry) => resolvesSameCredentials(owner, entry));
		const { configHash } = this.#config?.servers[name] ?? {};
		const alike = named.filter((entry) => entry.configHash === configHash);
		const latest = this.#liveBindings().at(-1);
		const latestOwn = latest && alike.find((entry) => resolvesSameCredentials(latest, entry));
		return latestOwn ?? alike.at(-1) ?? named.at(-1);
	}

	#entryRunning(name: string, server: ResolvedMcpServer): McpConnectionEntry | undefined {
		return [...this.#connections.values()].find(
			(entry) => entry.name === name && entry.configHash === server.configHash,
		);
	}

	/** Whether `entry` still serves: a re-key or a removal retires it under its key. */
	#isCurrent(entry: McpConnectionEntry): boolean {
		return this.#connections.get(entry.key) === entry;
	}

	/** The session a command of `pi` acts for; undefined for a caller that names none, or that no attach bound. */
	#callerOf(pi: object | undefined): McpSessionBinding | undefined {
		return pi === undefined ? undefined : this.#bindings.get(pi);
	}

	/**
	 * The agent dir and env a server's credentials resolve with: those its connection spawned with, else those of a
	 * live session that declares it, never the last attach's (senpi#2986).
	 */
	#credentialOptions(name: string): Pick<McpSessionOptions, "agentDir" | "env"> | undefined {
		const entry = this.#entryFor(name);
		if (entry !== undefined) return { agentDir: entry.agentDir, env: entry.env };
		const configHash = this.#config?.servers[name]?.configHash;
		return this.#liveBindings().find((binding) => declares(binding.config, name, configHash))?.options;
	}

	setMcpInstructions(instructions: string, sessionId?: string): void {
		if (sessionId === undefined) this.#mcpInstructions = instructions;
		else this.#mcpInstructionsBySession.set(sessionId, instructions);
	}

	/** The block for this session's prompt; a session with none yet (a joined scope) gets its own built now. */
	getMcpInstructions(sessionId?: string): string {
		if (
			[...this.#connections.values()].some((entry) => entry.credentialsCurrent?.() === false) ||
			(sessionId !== undefined && !this.#mcpInstructionsBySession.has(sessionId))
		) {
			refreshMcpInstructionsForSession(this, sessionId);
		}
		return sessionId === undefined ? this.#mcpInstructions : (this.#mcpInstructionsBySession.get(sessionId) ?? "");
	}

	#refreshAllMcpInstructions(): void {
		refreshMcpInstructionsForSession(this);
		for (const sessionId of this.#mcpInstructionsBySession.keys()) refreshMcpInstructionsForSession(this, sessionId);
	}

	/** `owner` (the session's `pi`) withdraws `provider` when that session is released: no retired ctx answers a form. */
	setMcpElicitationUiProvider(provider: (() => McpElicitationUi | undefined) | undefined, owner?: object): void {
		this.#elicitationUiProvider = provider;
		this.#elicitationUiOwner = provider === undefined ? undefined : owner;
	}

	bindMcpMrtrPresentation(pi: object, ui: ExtensionUIContext, sessionManager?: object): void {
		const binding = this.#bindings.get(pi);
		const presentation = getMcpMrtrPresentation(ui);
		if (binding && presentation) scopes.bindScopePresentation(binding, presentation, sessionManager);
	}

	#requestOrigin(
		binding: McpSessionBinding,
		entry: McpConnectionEntry,
		caller?: { readonly sessionManager?: object },
	): McpRequestOrigin {
		return scopes.scopedRequestOrigin(
			binding,
			entry,
			caller,
			() =>
				!this.#disposed &&
				!binding.lifetime.signal.aborted &&
				this.#bindings.get(binding.pi) === binding &&
				[...this.#connections.values()].includes(entry) &&
				declares(binding.config, entry.name, entry.configHash) &&
				entry.isCurrent?.() !== false &&
				entry.credentialsCurrent?.() !== false,
		);
	}

	getMcpElicitationUi(): McpElicitationUi | undefined {
		return this.#elicitationUiProvider?.();
	}
	/**
	 * The session a connection or project policy acts for, read on every use (senpi#9148): `declarer` while it is live,
	 * then the newest live peer that `actsForDeclared` once `declared()` is known, else none, and the caller fails closed.
	 * A binding is held only weakly, so what a connection keeps never holds a released session; an attach that bound none
	 * is never released and stays its own declarer.
	 */
	#liveDeclarer(
		declarer: McpConfigOwner,
		declared: () => McpDeclaredServer | undefined,
	): () => McpConfigOwner | undefined {
		const unbound = declarer.pi === undefined ? declarer : undefined;
		const binding = declarer.pi === undefined ? undefined : new WeakRef(declarer);
		return () => {
			if (unbound !== undefined) return unbound;
			const original = binding?.deref();
			if (original !== undefined && !original.lifetime.signal.aborted) return original;
			const server = declared();
			return server === undefined
				? undefined
				: this.#liveBindings().findLast((peer) => actsForDeclared(peer, server));
		};
	}

	/**
	 * The owner a project skill's policy acts for (senpi#9148). The policy outlives `skill.binding` on its server's
	 * connection, so its trust reads, grant prompts and notices follow `#liveDeclarer`: that binding while it is live, then
	 * a peer declaring the same policy (its config hash, known once prepared) from the same project with the same
	 * credentials, else none, which refuses every start and request and asks for no grant.
	 */
	#skillPolicyOwner(skill: {
		readonly binding: McpSessionBinding;
		readonly name: string;
		readonly skillName: string;
		readonly warnings: Map<string, string>;
	}): { readonly owner: ProjectSkillPolicyOwner; readonly prepared: (server: ResolvedMcpServer) => void } {
		const { name, skillName, warnings } = skill;
		const { cwd } = skill.binding;
		const { agentDir, env } = skill.binding.options;
		let declared: McpDeclaredServer | undefined;
		const live = this.#liveDeclarer(skill.binding, () => declared);
		return {
			prepared: (server) => {
				if (server.config === undefined || server.configHash === undefined) return;
				const credentialIdentity = mcpCredentialIdentity(server.config, name, agentDir, env);
				declared = { name, configHash: server.configHash, source: server.source, cwd, credentialIdentity };
			},
			owner: {
				context: () => live()?.context,
				cwd,
				options: skill.binding.options,
				ui: () => this.getMcpElicitationUi(),
				notice: (identity, names) => {
					const message =
						names.length === 0
							? ""
							: `Project MCP server ${name} (skill ${skillName}) withheld ${names.length} environment name(s): ${names.join(", ")}.`;
					live()?.pi?.events?.emit("security_notice", {
						category: "mcp-env-withheld",
						path: identity,
						message,
						remove: names.length === 0,
					});
					if (names.length === 0) {
						warnings.delete(identity);
						return;
					}
					if (!this.#skillServerWarnings.has(message)) {
						this.#skillServerWarnings.add(message);
						warnings.set(identity, message);
						createMcpLogger("skills").warn(message);
					}
				},
			},
		};
	}

	beginInteractiveAuth(serverName: string): boolean {
		if (this.#interactiveAuthServers.has(serverName)) return false;
		this.#interactiveAuthServers.add(serverName);
		return true;
	}

	endInteractiveAuth(serverName: string): void {
		this.#interactiveAuthServers.delete(serverName);
	}

	getPendingAuth(): Map<string, import("./auth/oauth-provider.ts").McpOAuthProvider> {
		return this.#pendingAuth;
	}

	/** With `pi`, the server as that session declares it, and nothing for a peer's (senpi#3001). */
	getAuthTarget(
		name: string,
		pi?: object,
	):
		| {
				config: McpServerDeclaredConfig;
				agentDir?: string;
				env?: Record<string, string | undefined>;
				callbackUrl?: string;
		  }
		| undefined {
		const own = pi === undefined ? undefined : this.#bindings.get(pi);
		const config = own?.config ?? (pi !== undefined && this.#servesPeers() ? undefined : this.#config);
		const server = config?.servers[name];
		if (server?.config === undefined) return undefined;
		// The session's own: the one connection of that name can be a peer's, with the peer's credentials.
		const credentials = own?.options ?? this.#credentialOptions(name);
		return {
			config: server.config,
			agentDir: credentials?.agentDir,
			env: credentials?.env,
			callbackUrl: config?.settings.oauthCallbackUrl,
		};
	}

	/** Live auth status without fetching catalogs or exposing credentials. */
	getServerAuthStatus(name: string, pi?: object): McpWireAuthStatus {
		const owner = this.#callerOf(pi);
		return wireAuthStatus(
			this.#entryFor(name, owner),
			(owner?.config ?? this.#config)?.servers[name],
			owner?.options ?? this.#credentialOptions(name),
		);
	}

	/** The instructions of the server `name` as the session declares it, or as the merged config does without one. */
	getServerInstructions(name: string, sessionId?: string): string | undefined {
		const entry = this.#entryFor(name, sessionId === undefined ? undefined : this.#statusOwner(sessionId));
		if (entry === undefined || entry.credentialsCurrent?.() === false) return undefined;
		return entry.connection.state === "connected"
			? entry.connection.client.getInstructions()
			: entry.cachedCatalog?.instructions;
	}

	/** Resolved `settings.nativeToolSearch` (auto | true | false | undefined).
	 * Drives the native provider tool-search adapter gate. */
	getNativeToolSearchSetting(): "auto" | boolean | undefined {
		return this.#config?.settings.nativeToolSearch;
	}
}

/**
 * Whether `binding` may use `entry`: its own config declares the server with the connection's config hash, and its
 * own agent dir and env resolve the credential identity the connection spawned with (senpi#2986). An undefined
 * identity (no bearer token, no stored OAuth tokens) matches only another undefined one, as in the connection key,
 * so a connection holding no credentials is shared and one holding credentials never reaches a session without them.
 */
function offersConnection(binding: McpSessionBinding, entry: McpConnectionEntry): boolean {
	const server = binding.config.servers[entry.name];
	if (server?.config === undefined || server.configHash !== entry.configHash) return false;
	if (wantedFolder(server, binding) !== entry.projectFolder) return false;
	const { agentDir, env } = binding.options;
	return mcpCredentialIdentity(server.config, entry.name, agentDir, env) === entry.credentialIdentity;
}

/**
 * Whether `owner` declares `entry`'s server with its config hash and resolves, now, the credentials the connection's
 * own agent dir and env resolve. Unlike `offersConnection`, a connection whose credentials went stale (revoked or
 * rotated tokens) still matches its own session, so that session's status reports it as needing auth; a peer's
 * connection with other credentials never matches.
 */
function resolvesSameCredentials(owner: McpConfigOwner, entry: McpConnectionEntry): boolean {
	const server = owner.config.servers[entry.name];
	if (server?.config === undefined || server.configHash !== entry.configHash) return false;
	if (wantedFolder(server, owner) !== entry.projectFolder) return false;
	const { agentDir, env } = owner.options;
	return (
		mcpCredentialIdentity(server.config, entry.name, agentDir, env) ===
		mcpCredentialIdentity(server.config, entry.name, entry.agentDir, entry.env)
	);
}

function credentialIdentityOf({ name, server, declarer }: Pick<McpWantedServer, "name" | "server" | "declarer">) {
	const { agentDir, env } = declarer.options;
	return server.config === undefined ? undefined : mcpCredentialIdentity(server.config, name, agentDir, env);
}

/** What makes two declarations one connection: name, settings and credentials. */
function wantedIdentity(name: string, server: ResolvedMcpServer, declarer: McpConfigOwner): readonly string[] {
	return [name, String(server.configHash), credentialIdentityOf({ name, server, declarer }) ?? "unknown"];
}

/** A project's server runs in its project and on that project's trust, also when two folders declare it alike. */
function wantedFolder(server: ResolvedMcpServer, owner: McpConfigOwner): string | undefined {
	return server.source === "project" || server.source === "claude" ? owner.projectFolder : undefined;
}

/** Whether `config` declares `name` as the same server, by config hash. */
function declares(config: ResolvedMcpConfig, name: string, configHash: string | undefined): boolean {
	const server = config.servers[name];
	return server !== undefined && server.configHash === configHash;
}

/**
 * Whether `peer` may act for a connection once the session that declared it is released (senpi#9148): it declares the
 * same server (by config hash, which carries a project skill's policy and provenance) from the same source and project,
 * and its own agent dir and env resolve the credentials the connection holds. Any other peer acts for nothing: no trust
 * read, grant prompt or re-key moves to another identity.
 */
function actsForDeclared(peer: McpSessionBinding, declared: McpDeclaredServer): boolean {
	const server = peer.config.servers[declared.name];
	if (server?.config === undefined || server.configHash !== declared.configHash) return false;
	if (server.source !== declared.source || peer.cwd !== declared.cwd) return false;
	const { agentDir, env } = peer.options;
	return mcpCredentialIdentity(server.config, declared.name, agentDir, env) === declared.credentialIdentity;
}

function wireAuthStatus(
	entry: McpConnectionEntry | undefined,
	server: ResolvedMcpServer | undefined,
	credentials: Pick<McpSessionOptions, "agentDir" | "env"> | undefined,
): McpWireAuthStatus {
	const mode = entry?.authPlan?.mode ?? (server?.config === undefined ? "none" : resolveAuthMode(server.config));
	switch (mode) {
		case "none":
			return "unsupported";
		case "bearer":
			return entry?.connection.state === "needs_auth" ? "notLoggedIn" : "bearerToken";
		case "oauth":
			return server?.config === undefined ||
				mcpCredentialIdentity(server.config, server.name, credentials?.agentDir, credentials?.env) === undefined
				? "notLoggedIn"
				: "oAuth";
		default:
			return assertNever(mode);
	}
}

/** `startupSettled` marks the one announcement that closes a session's startup window (senpi#4828). */
type McpWireStatusListener = (
	sessionId: string | undefined,
	snapshot: McpWireStatusSnapshot,
	startupSettled: boolean,
) => void;

function shouldCaptureWireStatus(ctx: McpSessionContext): boolean {
	return ctx.mode === "rpc";
}

function mapWireServerInfo(info: NonNullable<ReturnType<Client["getServerVersion"]>>): McpWireServerInfo {
	return {
		name: info.name,
		title: info.title ?? null,
		version: info.version,
		description: info.description ?? null,
		icons: info.icons?.map(toWireJsonValue) ?? null,
		websiteUrl: info.websiteUrl ?? null,
	};
}

function mapWireTool(tool: ListedTool): McpWireTool {
	return {
		name: tool.name,
		...(tool.title === undefined ? {} : { title: tool.title }),
		...(tool.description === undefined ? {} : { description: tool.description }),
		inputSchema: toWireJsonValue(tool.inputSchema),
		...(tool.outputSchema === undefined ? {} : { outputSchema: toWireJsonValue(tool.outputSchema) }),
		...(tool.annotations === undefined ? {} : { annotations: toWireJsonValue(tool.annotations) }),
		...(tool.icons === undefined ? {} : { icons: tool.icons.map(toWireJsonValue) }),
		...(tool._meta === undefined ? {} : { _meta: toWireJsonValue(tool._meta) }),
	};
}

function mapWireResource(resource: ListedResource): McpWireResource {
	return {
		uri: resource.uri,
		name: resource.name,
		...(resource.title === undefined ? {} : { title: resource.title }),
		...(resource.description === undefined ? {} : { description: resource.description }),
		...(resource.mimeType === undefined ? {} : { mimeType: resource.mimeType }),
		...(resource.size === undefined ? {} : { size: resource.size }),
		...(resource.annotations === undefined ? {} : { annotations: toWireJsonValue(resource.annotations) }),
		...(resource.icons === undefined ? {} : { icons: resource.icons.map(toWireJsonValue) }),
		...(resource._meta === undefined ? {} : { _meta: toWireJsonValue(resource._meta) }),
	};
}

function mapWireResourceTemplate(template: ListedResourceTemplate): McpWireResourceTemplate {
	return {
		uriTemplate: template.uriTemplate,
		name: template.name,
		...(template.title === undefined ? {} : { title: template.title }),
		...(template.description === undefined ? {} : { description: template.description }),
		...(template.mimeType === undefined ? {} : { mimeType: template.mimeType }),
		...(template.annotations === undefined ? {} : { annotations: toWireJsonValue(template.annotations) }),
		...(template.icons === undefined ? {} : { icons: template.icons.map(toWireJsonValue) }),
		...(template._meta === undefined ? {} : { _meta: toWireJsonValue(template._meta) }),
	};
}

function toWireJsonValue(value: unknown): McpWireJsonValue {
	if (value === null || typeof value === "boolean" || typeof value === "number" || typeof value === "string") {
		return value;
	}
	if (Array.isArray(value)) return value.map(toWireJsonValue);
	if (isRecord(value)) {
		const object: Record<string, McpWireJsonValue | undefined> = {};
		for (const [key, child] of Object.entries(value)) object[key] = toWireJsonValue(child);
		return object;
	}
	return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertNever(value: never): never {
	throw new Error(`Unhandled MCP auth mode: ${JSON.stringify(value)}`);
}

let service: McpService | null = null;

export function getMcpService(): McpService {
	if (service === null || service.isDisposed()) {
		service = new McpService({ servesManySessions: true });
	}
	return service;
}

export function resetMcpServiceForTests(): void {
	service = null;
	resetToolSearchServiceForTests();
}

export const MCP_DEFERRED_DISPOSE_TIMEOUT_ENV = "SENPI_MCP_DEFERRED_DISPOSE_TIMEOUT_MS";
const MCP_DEFERRED_DISPOSE_TIMEOUT_MS = 15_000;

/** Activate the current tool of every pre-D-42 name the history promoted; a v2 marker must name the same tool. */
function activateLegacyMcpToolNames(
	replay: McpLegacyToolNameReplay,
	markers: Iterable<ParsedActivationMarker>,
): string[] {
	const restored = new Set<string>();
	for (const marker of markers) {
		if (marker.version === 1) {
			for (const name of marker.names) {
				const alias = replay.aliases.get(name);
				if (alias !== undefined) restored.add(alias.current);
			}
			continue;
		}
		for (const activation of marker.activations) {
			const alias = replay.aliases.get(activation.name);
			if (alias !== undefined && alias.registrationId === activation.registrationId) restored.add(alias.current);
		}
	}
	const names = [...restored].sort();
	if (names.length > 0) replay.activate(names);
	return names;
}

/** How many credential re-keys a manual reconnect follows before it reconnects the connection it holds. */
const MAX_REKEY_HOPS = 3;

function noLongerConfigured(name: string): Error {
	return new Error(`MCP server ${name} is no longer configured; there is nothing to reconnect.`);
}

/** How long a release waits for pending attaches before it disposes anyway. */
function resolveMcpDeferredDisposeTimeoutMs(): number {
	const raw = process.env[MCP_DEFERRED_DISPOSE_TIMEOUT_ENV]?.trim();
	if (raw !== undefined && raw.length > 0) {
		const value = Number(raw);
		if (Number.isFinite(value) && value >= 0) return value;
	}
	return MCP_DEFERRED_DISPOSE_TIMEOUT_MS;
}
