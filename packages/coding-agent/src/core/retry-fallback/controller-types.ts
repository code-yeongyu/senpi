import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import type { FallbackCircuitAccess } from "./circuit.ts";
import type { SelectorCooldowns } from "./cooldown.ts";
import type { FallbackLogger } from "./log.ts";
import type { FallbackRevertPolicy } from "./settings.ts";
import type { UsageLimitScope } from "./usage-limit.ts";

export interface ActiveFallbackState {
	chainKey: string;
	originalSelector: string;
	/** The episode left a `-fast` model whose chain names its base model too, so each rung runs at its own model's tier. */
	rungsNameTiers: boolean;
	originalThinkingLevel?: ThinkingLevel;
	lastAppliedThinkingLevel?: ThinkingLevel;
	/** A billing failure pinned the fallback; only a staying revert policy creates one (senpi#7989). */
	pinnedByBilling: boolean;
	/** Whether the session stays on the fallback at a turn boundary - the only field consumers read. */
	pinned: boolean;
	/** The original provider's login id when the episode began; a sign-in moves it and releases a billing pin (senpi#4099). */
	recoveryRevision?: string;
	/** Wall-clock reset the usage limit behind a billing pin stated; the pin releases once it passes (senpi#4085). */
	pinnedUntil?: number;
}

/** Outage classes only: a provider policy refusal never falls back (senpi#7989). */
export type FallbackReason = "transient" | "hard-error" | "billing";
/** `turn`: the fallback ends with its turn. `session`: a staying revert policy keeps it across turns. */
export type FallbackScope = "turn" | "session";
/** Absent: the original recovered after its cooldown. `fallback-unusable`: the fallback itself could not serve. */
export type FallbackRevertCause = "fallback-unusable";
export type CircuitFailure = Pick<AssistantMessage, "errorMessage" | "errorCause"> & { retryAfterMs?: number };
/** What waits for the restore: the prompt of a starting turn, or a run already under way. */
export interface WaitingPrompt {
	/** A retry or a continuation of the current run, which must not wait for a check of the original. */
	readonly midRun?: true;
	readonly tokens?: number;
	readonly signal?: AbortSignal;
}
export interface ModelProbeResult {
	readonly ok: boolean;
	readonly errorMessage?: string;
}
/** A rung the switch refused during a fallback walk: its selector and the guard's message. */
export interface FallbackRungRefusal {
	readonly model: string;
	readonly detail: string;
}

export interface FallbackSettings {
	modelFallback: boolean;
	chains: Readonly<Record<string, readonly string[]>>;
	revertPolicy: FallbackRevertPolicy;
	/** `retry.modelConfigFallback`; absent means off. */
	modelConfigFallback?: boolean;
	retryReasons?: readonly import("./session-reasons.ts").SessionRetryReason[];
}

export interface RetryFallbackControllerDeps {
	getSettings(): FallbackSettings;
	registry: {
		find(provider: string, id: string): Model<Api> | undefined;
		getAll(): Model<Api>[];
		/** Ranks bare-selector expansion: OAuth-credential providers come first. */
		isUsingOAuth?(model: Model<Api>): boolean;
		/** Filters bare-selector expansion: a definitive `false` keeps a lane that can never serve out of the chain. */
		isFallbackEligible?(model: Model<Api>): boolean;
		/** With `getServiceTier`: pairs a base model with its `-fast` alias so an alias-keyed chain governs it. */
		getUpstreamModelId?(model: Model<Api>): string | undefined;
		getServiceTier?(model: Model<Api>): string | undefined;
	};
	cooldowns: SelectorCooldowns;
	/** Chain-entry circuits shared with every session in the process on the same agent dir. */
	circuits?: FallbackCircuitAccess;
	logger: FallbackLogger;
	switchModel(model: Model<Api>, thinking: ThinkingLevel, reason: "fallback" | "fallback-revert"): Promise<void>;
	/** Whether going back to `model` would first shorten the conversation, the waiting prompt included. */
	returnWouldCompact?(model: Model<Api>, promptTokens: number): boolean;
	/** Sends `model` one minimal request, without the conversation. No `errorMessage` when it was not asked or the wait was cancelled. */
	probeModel?(model: Model<Api>, signal: AbortSignal | undefined): Promise<ModelProbeResult>;
	/** True when `switchModel` refused this candidate itself (e.g. its window cannot hold the session), so the next rung may still fit. */
	isCandidateRefusal?(error: unknown): boolean;
	emit(
		event:
			| {
					type: "retry_fallback_applied";
					from: string;
					to: string;
					chainKey: string;
					reason: FallbackReason;
					scope: FallbackScope;
					limit?: UsageLimitScope;
			  }
			| { type: "retry_fallback_reverted"; from: string; to: string; cause?: FallbackRevertCause }
			| {
					type: "usage_limit_scope_probe";
					provider: string;
					heldFamily: string;
					probeFamily: string;
					outcome: "served" | "widened";
			  },
	): void;
	getCurrentSelector(): { model: Model<Api>; thinkingLevel?: ThinkingLevel } | undefined;
	isAuthAvailable(provider: string): boolean;
	/**
	 * The `loginId` the last sign-in stored for `provider` ("" when none did), never key material;
	 * `undefined` when it cannot be read. Only a sign-in writes a new id; a token refresh keeps it or drops it to "" (senpi#4099).
	 */
	recoveryRevision?(provider: string): Promise<string | undefined>;
}
