import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type AnthropicMessagesCompat, type Api, type Model, readByProviderId } from "@earendil-works/pi-ai";
import { getModels } from "@earendil-works/pi-ai/compat";
import { getBuiltinModelDataGeneratedAt } from "@earendil-works/pi-ai/providers/all";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { getAgentDir } from "../../../../config.ts";
import { withRemoteCatalog } from "../../../remote-catalog-provider.ts";
import type { ExtensionAPI, ProviderConfig } from "../../types.ts";
import { toBuiltinProviderContext } from "../provider-context.ts";
import { registerClaudeAccountCommand } from "./account-command.ts";
import { ANTHROPIC_SUBSCRIPTION_PROVIDER_ID } from "./account-management.ts";
import type { AnthropicSubscriptionCredential } from "./accounts.ts";
import { CLAUDE_SDK_OAUTH_API_ID } from "./api-id.ts";
import { plannedContextWindow } from "./context-window.ts";
import { claudeCliDefaultModel } from "./claude-cli-account-test.ts";
import { longContextAvailable, onLongContextAvailabilityChange } from "./long-context.ts";
import { registerLimitRecheck } from "./limit-recheck.ts";
import { createOAuthConfig } from "./oauth-login.ts";
import { registerSessionRegistry } from "./session-registry-wiring.ts";
import { requireAnthropicSubscriptionCwd } from "./session-cwd.ts";
import {
	type AnthropicSubscriptionProviderSettings,
	loadAnthropicSubscriptionProviderSettingsFromDisk,
} from "./settings.ts";
import { streamAnthropicSubscription } from "./stream.ts";
import { projectTrustFor } from "../../../session-project-trust.ts";

export { ANTHROPIC_SUBSCRIPTION_PROVIDER_ID } from "./account-management.ts";
export type AnthropicSubscriptionExtensionDeps = {
	readAmbientAuthStatus?: () => Promise<boolean>;
	/** Overrides the on-disk provider settings the auth predicate consults. */
	readSettings?: () => AnthropicSubscriptionProviderSettings;
};

/**
 * The lane's models carry the window their requests actually get, which is what compaction plans
 * against: the catalog window, except a legacy long-context id at Claude Code's 200k default after the
 * account refused its 1M opt-in (senpi#3408, senpi#3801). `forceAdaptiveThinking` is the one compat field
 * the lane reads: without it an id newer than the lane's own name list is asked for a thinking budget.
 */
export const anthropicSubscriptionModels = (
	longContext = longContextAvailable(),
	catalog: readonly Model<Api>[] = getModels("anthropic"),
) =>
	catalog.map((model) => ({
		id: model.id,
		name: model.name,
		reasoning: model.reasoning,
		input: model.input,
		cost: model.cost,
		...(model.releaseDate === undefined ? {} : { releaseDate: model.releaseDate }),
		contextWindow: plannedContextWindow(model, longContext),
		maxTokens: model.maxTokens,
		thinkingLevelMap: {
			...model.thinkingLevelMap,
			minimal: null,
		},
		compat: adaptiveThinkingCompat(model),
	}));

function adaptiveThinkingCompat({ compat }: Model<Api>): AnthropicMessagesCompat | undefined {
	return compat && "forceAdaptiveThinking" in compat
		? { forceAdaptiveThinking: compat.forceAdaptiveThinking }
		: undefined;
}

function readStoredCredential(providerId: string): AnthropicSubscriptionCredential | undefined {
	const authPath = join(getAgentDir(), "auth.json");
	if (!existsSync(authPath)) return undefined;
	try {
		const data = JSON.parse(readFileSync(authPath, "utf8")) as Record<string, AnthropicSubscriptionCredential>;
		// Read boundary (senpi#1989): this raw read bypasses AuthStorage, so it
		// never sees the auth.json key migration. An auth.json still keyed by the
		// legacy provider id would report the lane logged out with no error at
		// all, so try the canonical key first and then the legacy spelling.
		// `anthropic` is untouched by the rename and still resolves exactly.
		return readByProviderId(data, providerId);
	} catch {
		return undefined;
	}
}

type LimitRecheckAccounts = ReturnType<ReturnType<typeof registerLimitRecheck>["accounts"]>;

/** The lane's provider definition per 1M-window state; one catalog behind every definition it returns. */
export function anthropicSubscriptionProvider(
	cwd: string,
	projectTrusted: () => boolean = () => false,
	deps: AnthropicSubscriptionExtensionDeps = {},
	recheckAccounts: () => LimitRecheckAccounts | undefined = () => undefined,
): (longContext: boolean) => ProviderConfig {
	// The catalog host lists Claude models under `anthropic` only, and the `anthropic` provider refreshes only for
	// users with an API key, so the lane refreshes that catalog itself, into its own store entry (omo#17694).
	const catalog = withRemoteCatalog(anthropicProvider(), undefined, getBuiltinModelDataGeneratedAt());
	// The lane re-registers whenever the 1M window is refused or offered again, so the session's current
	// model, and compaction with it, plans against the window the requests get. Each registration is the
	// whole config: the runtime validates a registration on its own, not merged with the previous one.
	// The runtime rebuilds a provider from its registered list at the start of every refresh, so the refreshed rows
	// go into that same array; a new one would hide them from the pickers until the refresh ends.
	const models: ReturnType<typeof anthropicSubscriptionModels> = [];
	const listCatalog = (longContext: boolean) => {
		models.splice(0, models.length, ...anthropicSubscriptionModels(longContext, catalog.getModels()));
		return models;
	};
	return (longContext) => ({
		baseUrl: CLAUDE_SDK_OAUTH_API_ID,
		api: CLAUDE_SDK_OAUTH_API_ID,
		models: listCatalog(longContext),
		refreshModels: async (context) => {
			await catalog.refreshModels?.(context);
			return listCatalog(longContextAvailable());
		},
		streamSimple: (model, context, options) =>
			streamAnthropicSubscription(
				model,
				toBuiltinProviderContext(context),
				options,
				options?.streamKind === "main" ? recheckAccounts() : undefined,
			),
		// A verbatim `enabled: false` is the kill switch: the lane cannot serve, so
		// it must not consume an implicit fallback-expansion slot. An absent flag
		// stays eligible - an explicit senpi-side login keeps the lane usable.
		fallbackEligible: () => {
			try {
				const settings = deps.readSettings
					? deps.readSettings()
					: loadAnthropicSubscriptionProviderSettingsFromDisk(cwd, projectTrusted());
				return settings.enabled !== false;
			} catch {
				return true;
			}
		},
		// The lane selects among its accounts itself (pin, resident account, order, per-account and
		// per-model limits), so the generic credential pool must not choose a second time (senpi#2081).
		ownsAccountSelection: true,
		// Requests run Claude Code through @anthropic-ai/claude-agent-sdk as a subprocess, under Claude logins on this machine.
		localOnly: true,
		oauth: createOAuthConfig({
			readCurrent: async () => readStoredCredential(ANTHROPIC_SUBSCRIPTION_PROVIDER_ID),
			readAmbientAuthStatus: deps.readAmbientAuthStatus,
			readSettings: () => {
				try {
					const settings = deps.readSettings
						? deps.readSettings()
						: loadAnthropicSubscriptionProviderSettingsFromDisk(cwd, projectTrusted());
					return { tokenInjection: settings.tokenInjection, enabled: settings.enabled };
				} catch {
					return undefined;
				}
			},
			claudeCli: {
				cwd: () => cwd,
				providerSettings: () =>
					deps.readSettings
						? deps.readSettings()
						: loadAnthropicSubscriptionProviderSettingsFromDisk(cwd, projectTrusted()),
				defaultModel: () => claudeCliDefaultModel(cwd, projectTrusted()),
			},
		}),
	});
}

export function registerAnthropicSubscriptionExtension(
	pi: ExtensionAPI,
	deps: AnthropicSubscriptionExtensionDeps = {},
): void {
	const cwd = requireAnthropicSubscriptionCwd(pi.cwd);
	// The bound session's decided trust, looked up by its id (never through a context a disposed session leaves behind);
	// before a session binds, or after it is gone, the launch flag or the saved decision.
	let sessionId: string | undefined;
	pi.on("session_start", (_event, ctx) => {
		sessionId = ctx.sessionManager.getSessionId();
	});
	const projectTrusted = (): boolean => projectTrustFor({ sessionId, cwd });
	registerClaudeAccountCommand(pi);
	registerSessionRegistry(pi);
	const limitRecheck = registerLimitRecheck(pi);
	const providerConfig = anthropicSubscriptionProvider(cwd, projectTrusted, deps, limitRecheck.accounts);
	pi.registerProvider(ANTHROPIC_SUBSCRIPTION_PROVIDER_ID, providerConfig(longContextAvailable()));
	const stopFollowingLongContext = onLongContextAvailabilityChange((available) => {
		pi.registerProvider(ANTHROPIC_SUBSCRIPTION_PROVIDER_ID, providerConfig(available));
	});
	pi.on("session_shutdown", () => {
		stopFollowingLongContext();
		limitRecheck.reset();
	});
}

export default function anthropicSubscriptionExtension(pi: ExtensionAPI): void {
	registerAnthropicSubscriptionExtension(pi);
}
