import type { Api, Model } from "@earendil-works/pi-ai";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import { findBaseModel, findFastModel } from "../../fast-model-pair.ts";
import type { ModelRegistry } from "../../model-registry.ts";
import { canonicalizeFallbackChains, listsModel, resolveChainKey } from "../../retry-fallback/chains.ts";
import { type ModelServiceTier, SettingsManager } from "../../settings-manager.ts";
import { serviceTierForProvider, ultrafastSelectionWarning } from "../../ultrafast-lanes.ts";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext, ServiceTier } from "../types.ts";

export type { ServiceTier };

type ProviderPayload = Record<string, unknown>;

const OPENAI_CODEX_RESPONSES_API = "openai-codex-responses";
export const CODEX_RESPONSES_API = OPENAI_CODEX_RESPONSES_API;
const PRIORITY_TIER: ServiceTier = "priority";
const SERVICE_TIER_APIS: ReadonlySet<Api> = new Set(["openai-responses", OPENAI_CODEX_RESPONSES_API]);
const FAST_ARGUMENTS = ["on", "off"] as const;
const FAST_USAGE = "Usage: /fast [on|off]";

type FastArgument = (typeof FAST_ARGUMENTS)[number];

function isRecord(value: unknown): value is ProviderPayload {
	return typeof value === "object" && value !== null;
}

/** Whether requests for this API accept the OpenAI `service_tier` field. */
export function supportsServiceTier(api: Api | undefined): boolean {
	return api !== undefined && SERVICE_TIER_APIS.has(api);
}

export function addServiceTierToPayload(api: Api | undefined, payload: unknown, serviceTier?: ServiceTier): unknown {
	if (!supportsServiceTier(api) || !serviceTier) {
		return payload;
	}

	if (!isRecord(payload) || payload.service_tier !== undefined) {
		return payload;
	}

	return {
		...payload,
		service_tier: serviceTier,
	};
}

function removeServiceTierFromPayload(api: Api | undefined, payload: unknown): unknown {
	if (!supportsServiceTier(api) || !isRecord(payload) || payload.service_tier === undefined) return payload;
	const { service_tier: _serviceTier, ...rest } = payload;
	return rest;
}

function getRequestModelId(modelRegistry: ModelRegistry, model: Model<Api>): string {
	return modelRegistry.getUpstreamModelId(model) ?? model.id;
}

/**
 * The model that owns this model's persisted service-tier preference.
 *
 * A `-fast` catalog variant and its base model are one model to the user (`/fast` just swaps
 * between them), so both must read and write ONE key. Anything else can hold contradictory
 * preferences for the same choice.
 */
export function resolveServiceTierMemoryModel(modelRegistry: ModelRegistry, model: Model<Api>): Model<Api> {
	return findBaseModel(modelRegistry, model) ?? model;
}

/** Remembered service tier for this model, normalized onto its base-model key. */
function getRememberedServiceTier(
	settingsManager: SettingsManager,
	modelRegistry: ModelRegistry,
	model: Model<Api>,
): ServiceTier | undefined {
	const memoryModel = resolveServiceTierMemoryModel(modelRegistry, model);
	return settingsManager.getModelServiceTier(memoryModel.provider, memoryModel.id);
}

/** Host capabilities `applyFastMode` needs; satisfied by an extension context plus `pi`. */
export interface FastModeContext {
	cwd: string;
	agentDir: string;
	model: Model<Api> | undefined;
	modelRegistry: ModelRegistry;
	/** Tier the host resolved for the active model (scoped/favorite pin or catalog). */
	serviceTier: ServiceTier | undefined;
	/** The model an active fallback returns to, as `provider/id`. */
	fallbackOriginal: string | undefined;
	isProjectTrusted(): boolean;
	notify(message: string, level: "info" | "warning" | "error"): void;
	setSessionModel(model: Model<Api>): Promise<boolean>;
	setSessionFastMode(enabled: boolean): void;
}

export interface FastModeResult {
	/** Fast mode state after the call; unchanged when the request was refused. */
	enabled: boolean;
	/** False when the request was refused (non-Codex model, active pin, failed model switch). */
	applied: boolean;
	/** The just-persisted tier (or the unchanged one when refused); `"priority"` on, `"auto"` off. */
	recordedTier: ServiceTier;
	message: string;
}

/**
 * Whether the active model's priority tier is PINNED by the user's model selection (a scoped
 * or favorite `provider/id:priority` pattern) rather than inherited from the catalog.
 *
 * `ctx.serviceTier` merges both sources, so a priority the catalog does not explain must have
 * come from a `:priority` decorator; checking `scopedModels` alone would miss favorite pins,
 * which the session resolves the same way.
 */
function hasPriorityPin(ctx: FastModeContext, model: Model<Api>): boolean {
	if (ctx.serviceTier !== PRIORITY_TIER) return false;
	return ctx.modelRegistry.getServiceTier(model) !== PRIORITY_TIER;
}

/**
 * Single entry point for turning fast mode on/off: the `/fast` command and any other surface
 * (RPC) must go through this so persistence and `-fast` key normalization exist exactly once.
 *
 * `off` persists an explicit `"auto"` rather than deleting the key: deletion re-inherits the
 * catalog/global tier, which is what the user just asked to turn off.
 */
export async function applyFastMode(ctx: FastModeContext, enabled: boolean): Promise<FastModeResult> {
	const model = ctx.model;
	if (model?.api !== OPENAI_CODEX_RESPONSES_API) {
		const message = "Fast mode is only available for ChatGPT Subscription models.";
		ctx.notify(message, "warning");
		return { enabled: false, applied: false, recordedTier: "auto", message };
	}

	if (ctx.serviceTier === "ultrafast") {
		const message = "Service tier is fixed to ultrafast by the active model selection.";
		ctx.notify(message, "info");
		return { enabled: false, applied: false, recordedTier: "ultrafast", message };
	}

	if (!enabled && hasPriorityPin(ctx, model)) {
		// The pin outranks the memory, so writing "auto" here would be a silent no-op on the wire.
		const message = "Fast mode is fixed by the active model selection's priority tier.";
		ctx.notify(message, "info");
		// The pin keeps the model on priority no matter what the memory says, so that is the honest
		// tier to report; nothing was written, and no caller reads this field when `applied` is false.
		return { enabled: true, applied: false, recordedTier: PRIORITY_TIER, message };
	}

	const settingsManager = SettingsManager.create(ctx.cwd, ctx.agentDir, { projectTrusted: ctx.isProjectTrusted() });
	const memoryModel = resolveServiceTierMemoryModel(ctx.modelRegistry, model);
	const tier: ModelServiceTier = enabled ? "priority" : "auto";
	settingsManager.setModelServiceTier(memoryModel.provider, memoryModel.id, tier);
	await settingsManager.flush();

	const baseModel = findBaseModel(ctx.modelRegistry, model);
	const fastModel = findFastModel(ctx.modelRegistry, model);
	// Turned off on the standard-tier rung of a `-fast` model, the session must not return to that `-fast` model.
	const leavesFast = fastModel !== undefined && ctx.fallbackOriginal === `${fastModel.provider}/${fastModel.id}`;
	const targetModel = enabled ? fastModel : (baseModel ?? (leavesFast ? model : undefined));
	if (targetModel) {
		if (!(await ctx.setSessionModel(targetModel))) {
			const message = `Could not switch to ${targetModel.provider}/${targetModel.id}.`;
			ctx.notify(message, "error");
			return { enabled: baseModel === undefined, applied: false, recordedTier: "auto", message };
		}
	}

	ctx.setSessionFastMode(enabled);
	const labelModel = targetModel ?? model;
	const message = `Fast mode ${enabled ? "enabled" : "disabled"}: ${labelModel.id}`;
	ctx.notify(message, "info");
	return { enabled, applied: true, recordedTier: tier, message };
}

/** Whether the `-fast` model's own fallback chain reaches its base model at the standard tier, as a rung of its own. */
function fallsBackToBase(
	ctx: ExtensionContext,
	fastModel: Model<Api>,
	baseModel: Model<Api>,
	thinking: ReturnType<ExtensionAPI["getThinkingLevel"]>,
): boolean {
	const settings = ctx.sessionSettings.getRetryFallbackSettings();
	if (!settings.modelFallback) return false;
	const pin = ctx.scopedModels.find(({ model }) => model.provider === baseModel.provider && model.id === baseModel.id);
	if ((pin?.serviceTier ?? ctx.modelRegistry.getServiceTier(baseModel)) === PRIORITY_TIER) return false;
	const chains = canonicalizeFallbackChains(settings.chains, ctx.modelRegistry);
	const key = resolveChainKey(fastModel, thinking, chains);
	return key !== undefined && listsModel(chains[key] ?? [], baseModel, ctx.modelRegistry);
}

function toCompletions(values: readonly string[], prefix: string): AutocompleteItem[] | null {
	const matches = values.filter((value) => value.startsWith(prefix.trim()));
	return matches.length > 0 ? matches.map((value) => ({ value, label: value })) : null;
}

function toFastModeContext(pi: ExtensionAPI, ctx: ExtensionCommandContext): FastModeContext {
	return {
		cwd: ctx.cwd,
		agentDir: ctx.agentDir,
		model: ctx.model,
		modelRegistry: ctx.modelRegistry,
		serviceTier: ctx.serviceTier,
		fallbackOriginal: ctx.sessionSettings.getFallbackStatus()?.originalSelector,
		isProjectTrusted: () => ctx.isProjectTrusted(),
		notify: (message, level) => ctx.ui.notify(message, level),
		setSessionModel: (model) => pi.setSessionModel(model),
		setSessionFastMode: (enabled) => pi.setSessionFastMode(enabled),
	};
}

export default function serviceTierExtension(pi: ExtensionAPI): void {
	let settingsServiceTier: ServiceTier | undefined;
	/** The `-fast` model this session was started on, until a model is picked, and which of the pair it was last put on. */
	let startedOnFast: { model: Model<Api>; putOn: string | undefined } | undefined;
	let lastUltrafastWarningKey: string | undefined;

	pi.on("session_start", async (_event, ctx) => {
		const settingsManager = SettingsManager.create(ctx.cwd, ctx.agentDir, { projectTrusted: ctx.isProjectTrusted() });
		settingsServiceTier = settingsManager.getOpenAIServiceTier();
		startedOnFast = undefined;

		const model = ctx.model;
		if (model?.api !== OPENAI_CODEX_RESPONSES_API) {
			pi.setSessionFastMode(false);
			return;
		}

		// Fast mode is remembered per model, so a new session inherits the user's last choice for
		// THIS model instead of silently starting off. A model whose catalog/scoped tier is already
		// `priority` (a models.json priority entry, or a `-fast`-less codex model) is treated as
		// fast-active when nothing is remembered; an explicit remembered `"auto"` (`/fast off`)
		// wins over that inheritance. Malformed values read back as undefined.
		//
		// The flag is derived from the POST-swap model for ordinary starts, but an explicit `-fast`
		// selection is an explicit fast-mode request even though its catalog tier disappears with the
		// swap to the base model. Preserve the requested level across that swap as well; the session
		// setter clamps it against the base model's thinkingLevelMap without changing global defaults.
		const remembered = getRememberedServiceTier(settingsManager, ctx.modelRegistry, model);
		const requestedThinkingLevel = pi.getThinkingLevel();

		const baseModel = findBaseModel(ctx.modelRegistry, model);
		if (baseModel) {
			await pi.setSessionModel(baseModel);
			startedOnFast = { model, putOn: ctx.model?.id };
			if (requestedThinkingLevel !== undefined) {
				pi.setSessionThinkingLevel(requestedThinkingLevel);
			}
		}

		pi.setSessionFastMode(
			ctx.serviceTier !== "ultrafast" &&
				(baseModel !== undefined ||
					remembered === PRIORITY_TIER ||
					(remembered === undefined && ctx.serviceTier === PRIORITY_TIER)),
		);
	});

	// On its base model the session cannot fall back to that model: the controller skips the standard tier as the rung in
	// flight (senpi#9580). So a session started on a `-fast` model runs on it while its chain names both tiers, and on the
	// base model in fast mode otherwise. Each turn asks the chains of that moment.
	pi.on(
		"before_agent_start",
		async (event, ctx) => {
			// A preview changes nothing, and both models of the pair send the same request.
			if (event.preview === true) return;
			if (!startedOnFast || ctx.sessionSettings.getFallbackStatus()) return;
			// Picking the model a fallback had stopped on changes no model, so it sends no model_select.
			if (ctx.model?.id !== startedOnFast.putOn) startedOnFast = undefined;
			if (!startedOnFast || ctx.effectiveServiceTier !== PRIORITY_TIER) return;
			const fastModel = startedOnFast.model;
			const baseModel = findBaseModel(ctx.modelRegistry, fastModel);
			if (!baseModel) return;
			const thinkingLevel = pi.getThinkingLevel();
			const target = fallsBackToBase(ctx, fastModel, baseModel, thinkingLevel) ? fastModel : baseModel;
			if (target.id === startedOnFast.putOn) return;
			if (await pi.setSessionModel(target)) pi.setSessionThinkingLevel(thinkingLevel);
			startedOnFast = { model: fastModel, putOn: ctx.model?.id };
		},
		{ previewSafe: true },
	);

	pi.on("model_select", (event, ctx) => {
		// A fallback keeps the user's choices: the session computes the tier of each rung from them.
		if (event.source === "fallback" || event.source === "fallback-revert") return;
		startedOnFast = undefined;

		// `service_tier` is an OpenAI-family request field, so picking a non-Codex model or an explicit Ultrafast one ends
		// fast mode. Codex -> Codex keeps it (see service-tier-extension.test.ts "keeps session fast mode on across a
		// mid-session switch to another Codex model").
		if (event.model.api !== OPENAI_CODEX_RESPONSES_API || ctx.serviceTier === "ultrafast") {
			pi.setSessionFastMode(false);
		}
	});

	pi.registerCommand("fast", {
		description: "Turn ChatGPT Subscription fast mode on or off for the current model",
		argumentHint: "[on|off]",
		requiresArguments: false,
		getArgumentCompletions: (prefix) => toCompletions(FAST_ARGUMENTS, prefix),
		handler: async (args, ctx) => {
			const argument = args.trim().toLowerCase();
			if (argument !== "" && !FAST_ARGUMENTS.includes(argument as FastArgument)) {
				ctx.ui.notify(FAST_USAGE, "error");
				return;
			}

			// No argument keeps the established toggle UX.
			const active = ctx.effectiveServiceTier === PRIORITY_TIER;
			const enabled = argument === "" ? !active : argument === "on";
			await applyFastMode(toFastModeContext(pi, ctx), enabled);
		},
	});

	pi.on("before_provider_request", (event, ctx) => {
		// The session computes the tier; this hook only puts it on the wire. A response's own tier echo reads `auto` or
		// `default` whether or not one was sent, so it cannot confirm the request (#545).
		const effectiveServiceTier =
			ctx.model?.api === OPENAI_CODEX_RESPONSES_API || ctx.serviceTier === "ultrafast"
				? ctx.effectiveServiceTier
				: (ctx.serviceTier ?? settingsServiceTier);
		const requestModel = ctx.model
			? { provider: ctx.model.provider, id: getRequestModelId(ctx.modelRegistry, ctx.model) }
			: undefined;
		const warning = requestModel ? ultrafastSelectionWarning(requestModel, effectiveServiceTier) : undefined;
		const warningKey = warning ? `${requestModel?.provider}/${requestModel?.id}:${warning}` : undefined;
		if (warning && warningKey !== lastUltrafastWarningKey) ctx.ui.notify(warning, "warning");
		lastUltrafastWarningKey = warningKey;

		const providerServiceTier = serviceTierForProvider(ctx.model?.provider, effectiveServiceTier);
		if (effectiveServiceTier === "ultrafast" && providerServiceTier === undefined) {
			return removeServiceTierFromPayload(ctx.model?.api, event.payload);
		}
		return addServiceTierToPayload(ctx.model?.api, event.payload, providerServiceTier);
	});
}
