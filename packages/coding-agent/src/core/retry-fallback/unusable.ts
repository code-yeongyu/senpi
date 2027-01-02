import type { Api, Model } from "@earendil-works/pi-ai";
import type { CandidateRegistry } from "./candidates.ts";
import { isHealthExhaustionFailure } from "./circuit-probes.ts";
import type { CircuitFailure } from "./controller-types.ts";
import type { SelectorCooldowns } from "./cooldown.ts";
import { fallbackClassificationText } from "./classification-text.ts";
import { isBillingErrorMessage } from "./billing.ts";
import { failureUpstream, modelUpstream } from "./upstream.ts";
import { type UsageLimitScope, usageLimitScope } from "./usage-limit.ts";
import type { AccountLimits } from "../subscription-limits/limit-store.ts";
import { accountsWithCapacity } from "../subscription-limits/usage-capacity.ts";

type ModelRef = Pick<Model<Api>, "provider" | "id">;

// A weekly window binds the account (seven_day) or one family (seven_day_opus/...); the text alone cannot tell.
const WEEKLY_LIMIT = /\bweekly\b[^.]*\blimit\b/i;
const MODEL_FAMILY = /(?:^|[^a-z])(opus|sonnet|haiku|fable|mythos|gpt|chatgpt|codex|o\d)(?:[^a-z]|$)/i;
// A session window or a shared wallet is not an ambiguous limit, even on a gateway (#3131, #4577).
const SHARED_LIMIT =
	/\b(?:account|shared|global|session|organization|workspace|service-wide|credit[- ]balance|purchase credits)\b/i;

type NarrowHold =
	| { kind: "family"; name: string; inferred: true; gatewayUpstream?: string }
	| { kind: "upstream"; name: string; inferred: boolean };
type LimitHold = NarrowHold | { kind: "account"; widened?: UsageLimitScopeProbe };

/** The model family a model id belongs to, when it names one. */
function modelFamilyOf(modelId: string): string | undefined {
	const family = MODEL_FAMILY.exec(modelId)?.[1]?.toLowerCase();
	return family === "chatgpt" ? "gpt" : family;
}

/** A once-per-provider check of a limit that named no family (senpi#5596). */
export type UsageLimitScopeProbe = {
	readonly provider: string;
	readonly heldFamily: string;
	readonly probeFamily: string;
	readonly outcome: "served" | "widened";
};

/**
 * Chain entries this session has seen refuse to serve for a reason retrying cannot
 * fix within the cooldown: an account-wide usage limit or billing failure (every
 * model on that provider is out) or a model-scoped limit/exhaustion (that entry is
 * out). Backed by the session's selector cooldowns under namespaced keys, so it is
 * runtime-only and expires on the same injected clock as every other suppression.
 *
 * A gateway may serve several upstreams. A named upstream holds only its own
 * routes (#4577); an unnamed limit can be narrowed using the registry until
 * a distinct upstream confirms it (#9065). A response the provider serves is
 * proof against the holds it contradicts, so `noteServed` releases them.
 */
export class UnusableEntries {
	private readonly cooldowns: SelectorCooldowns;
	private readonly registry: CandidateRegistry;
	private readonly chain: () => readonly ModelRef[];
	private readonly accountErrors = new Map<string, string>();
	/** Wall-clock time each provider's account hold began: only usage reported after it can lift it (senpi#6536). */
	private readonly accountHeldSince = new Map<string, number>();
	/** An inferred hold, awaiting one request on another family or upstream. */
	private readonly pendingProbes = new Map<string, NarrowHold>();
	private readonly widenedFamilies = new Map<string, readonly string[]>();
	private readonly familyErrors = new Map<string, string>();
	/** The failure text behind each gateway upstream hold (senpi#4577). */
	private readonly upstreamErrors = new Map<string, string>();

	constructor(cooldowns: SelectorCooldowns, registry: CandidateRegistry, chain: () => readonly ModelRef[]) {
		this.cooldowns = cooldowns;
		this.registry = registry;
		this.chain = chain;
	}

	/** Predict the same exclusion the eventual walk records, without spending the probe early (#9065). */
	previewLimit(model: ModelRef, failure: CircuitFailure): (candidate: ModelRef) => boolean {
		if (usageLimitScope(failure) === "model")
			return (candidate) => candidate.provider === model.provider && candidate.id === model.id;
		const hold = this.limitHold(model, failure);
		return (candidate) =>
			candidate.provider === model.provider && (hold.kind === "account" || matchesHold(hold, candidate));
	}

	/** A family probe must not be spent on another version of that family or on an unidentified route. */
	skipCandidate(model: ModelRef): boolean {
		if (this.isSpent(model) || this.heldFamily(model)) return true;
		const pending = this.pendingProbe(model.provider);
		return pending !== undefined && matchesHold(pending, model);
	}

	scope(model: ModelRef, failure: CircuitFailure): UsageLimitScope | undefined {
		const scope = usageLimitScope(failure);
		return scope === "account" && this.limitHold(model, failure).kind !== "account" ? "model" : scope;
	}

	note(model: Model<Api>, failure: CircuitFailure): UsageLimitScopeProbe | undefined {
		const scope = usageLimitScope(failure);
		if (scope === "account") {
			const hold = this.limitHold(model, failure);
			const errorMessage = failure.errorMessage ?? "usage limit reached";
			if (hold.kind === "account") {
				this.pendingProbes.delete(model.provider);
				if (!this.isProviderSpent(model.provider)) this.widenedFamilies.delete(model.provider);
				if (hold.widened)
					this.widenedFamilies.set(model.provider, [hold.widened.heldFamily, hold.widened.probeFamily]);
				this.noteAccount(model.provider, failure);
				this.accountErrors.set(model.provider, errorMessage);
				return hold.widened;
			}
			if (hold.inferred) this.pendingProbes.set(model.provider, hold);
			else this.pendingProbes.delete(model.provider);
			const key = holdKey(model.provider, hold);
			this.cooldowns.note(key, failure);
			const errors = hold.kind === "family" ? this.familyErrors : this.upstreamErrors;
			errors.set(key, errorMessage);
		} else if (scope === "model" || isHealthExhaustionFailure(failure.errorMessage)) {
			this.cooldowns.note(entryKey(model), failure);
		}
		return undefined;
	}

	/** Resolve a live probe and release only the account, upstream, family and entry the response disproves. */
	noteServed(model: ModelRef): UsageLimitScopeProbe | undefined {
		const held = this.pendingProbe(model.provider);
		const family = modelFamilyOf(model.id);
		const served = held?.kind === "upstream" ? modelUpstream(model.id) : family;
		this.releaseServed(model, family);
		if (held === undefined || served === undefined) return undefined;
		this.pendingProbes.delete(model.provider);
		if (held.name === served) return undefined;
		return { provider: model.provider, heldFamily: held.name, probeFamily: served, outcome: "served" };
	}

	/** The weekly-limit family hold on `model`, while it lasts (senpi#5596). */
	heldFamily(model: ModelRef): { readonly family: string; readonly errorMessage: string } | undefined {
		const family = modelFamilyOf(model.id);
		if (family === undefined) return undefined;
		const key = familyKey(model.provider, family);
		const errorMessage = this.familyErrors.get(key);
		return errorMessage !== undefined && this.cooldowns.isSuppressed(key) ? { family, errorMessage } : undefined;
	}

	/** The two families a no-family limit was confirmed on before it widened to the account. */
	widenedFamiliesOf(provider: string): readonly string[] | undefined {
		return this.isProviderSpent(provider) ? this.widenedFamilies.get(provider) : undefined;
	}

	/** The provider's whole account is held: none of its models serve. */
	isProviderSpent(provider: string): boolean {
		return this.cooldowns.isSuppressed(accountKey(provider));
	}

	/** The account or the gateway upstream serving `model` is held (senpi#4577). */
	isSpent(model: ModelRef): boolean {
		return this.spentKey(model) !== undefined;
	}

	accountError(provider: string): string | undefined {
		return this.isProviderSpent(provider) ? this.accountErrors.get(provider) : undefined;
	}

	/** The failure text of the account or upstream hold that rules `model` out, if one does. */
	spentError(model: ModelRef): string | undefined {
		const key = this.spentKey(model);
		if (key === undefined) return undefined;
		return key === accountKey(model.provider) ? this.accountErrors.get(model.provider) : this.upstreamErrors.get(key);
	}

	/** Wall-clock time the provider said its account limit resets; undefined when the hold is a guessed default. */
	accountResetAt(provider: string): number | undefined {
		return this.cooldowns.statedResetAt(accountKey(provider));
	}

	/** The latest stated reset that applies to this model. */
	statedResetAt(model: ModelRef): number | undefined {
		const family = modelFamilyOf(model.id);
		const upstream = modelUpstream(model.id);
		const keys = [accountKey(model.provider), entryKey(model)];
		if (family) keys.push(familyKey(model.provider, family));
		if (upstream) keys.push(upstreamKey(model.provider, upstream));
		return Math.max(...keys.map((key) => this.cooldowns.statedResetAt(key) ?? 0)) || undefined;
	}

	/**
	 * Drops an account hold whose length was a guessed default, so the next request asks the provider again
	 * (senpi#5568). A hold with a reset the provider stated is kept. Returns whether a hold was dropped.
	 */
	releaseGuessedAccountHold(provider: string): boolean {
		if (this.accountResetAt(provider) !== undefined) return false;
		return this.releaseAccountHold(provider);
	}

	/**
	 * Drops the provider's account hold when usage one of its accounts reported after the hold began shows it can
	 * serve again: the provider lifted the limit before the reset it stated (senpi#6536). Returns whether one was dropped.
	 */
	releaseAccountHoldShownServable(provider: string, usage: readonly AccountLimits[]): boolean {
		const since = this.accountHeldSince.get(provider);
		if (since === undefined || !this.isProviderSpent(provider)) return false;
		if (accountsWithCapacity(usage, provider, since, this.cooldowns.wallClock()).length === 0) return false;
		return this.releaseAccountHold(provider);
	}

	/** Drops the provider's account hold, whatever its length; returns whether one was held (senpi#5590). */
	releaseAccountHold(provider: string): boolean {
		if (!this.isProviderSpent(provider)) return false;
		this.clearAccount(provider);
		this.clearFamilyHolds(provider);
		return true;
	}

	isUnusable(model: Model<Api>): boolean {
		const family = modelFamilyOf(model.id);
		return (
			this.isSpent(model) ||
			this.cooldowns.isSuppressed(entryKey(model)) ||
			(family !== undefined && this.cooldowns.isSuppressed(familyKey(model.provider, family)))
		);
	}

	clear(model: Model<Api>): void {
		// A deliberate model selection allows the user to probe after reauth/reset.
		this.cooldowns.clear(entryKey(model));
		this.clearAccount(model.provider);
		this.clearUpstreamHolds(model.provider);
		this.clearFamilyHolds(model.provider);
	}

	/** The provider's accounts changed (a login, an added or re-authorized account): every hold it earned is stale. */
	clearProvider(provider: string, models: readonly Model<Api>[]): void {
		this.clearAccount(provider);
		for (const model of models) {
			if (model.provider === provider) this.cooldowns.clear(entryKey(model));
		}
		this.clearUpstreamHolds(provider);
		this.clearFamilyHolds(provider);
	}

	private noteAccount(provider: string, failure: CircuitFailure): void {
		this.cooldowns.note(accountKey(provider), failure);
		this.accountHeldSince.set(provider, this.cooldowns.wallClock());
	}

	private clearAccount(provider: string): void {
		this.cooldowns.clear(accountKey(provider));
		this.accountErrors.delete(provider);
		this.accountHeldSince.delete(provider);
		this.widenedFamilies.delete(provider);
	}

	private releaseServed(model: ModelRef, family: string | undefined): void {
		this.cooldowns.clear(entryKey(model));
		this.clearAccount(model.provider);
		const upstream = modelUpstream(model.id);
		if (upstream !== undefined) {
			this.cooldowns.clear(upstreamKey(model.provider, upstream));
			this.upstreamErrors.delete(upstreamKey(model.provider, upstream));
		}
		if (family !== undefined) {
			this.cooldowns.clear(familyKey(model.provider, family));
			this.familyErrors.delete(familyKey(model.provider, family));
		}
	}

	private spentKey(model: ModelRef): string | undefined {
		const account = accountKey(model.provider);
		if (this.cooldowns.isSuppressed(account)) return account;
		const upstream = modelUpstream(model.id);
		if (upstream === undefined) return undefined;
		const key = upstreamKey(model.provider, upstream);
		return this.cooldowns.isSuppressed(key) ? key : undefined;
	}

	private pendingProbe(provider: string): NarrowHold | undefined {
		const held = this.pendingProbes.get(provider);
		return held && this.cooldowns.isSuppressed(holdKey(provider, held)) ? held : undefined;
	}

	/** One observation may reach the controller multiple times. Only a different live group confirms it. */
	private limitHold(model: ModelRef, failure: CircuitFailure): LimitHold {
		const { provider } = model;
		// This path handles only account-looking failures. Never narrow an explicit account verdict.
		if (failure.errorCause?.type === "usage_limit" || this.isProviderSpent(provider)) return { kind: "account" };
		const hold = this.narrowHold(model, fallbackClassificationText(failure.errorMessage) ?? "");
		if (!hold) return { kind: "account" };
		const held = this.pendingProbe(provider);
		if (!hold.inferred || !held || (held.kind === hold.kind && held.name === hold.name)) return hold;
		// Two families of a single registered gateway vendor prove only that vendor is spent.
		const heldFamily = held.kind === "family" ? (held.gatewayUpstream ?? held.name) : held.name;
		const probeFamily = hold.kind === "family" ? (hold.gatewayUpstream ?? hold.name) : hold.name;
		if (heldFamily === probeFamily) return { kind: "upstream", name: heldFamily, inferred: true };
		return {
			kind: "account",
			widened: { provider, heldFamily, probeFamily, outcome: "widened" },
		};
	}

	private narrowHold(model: ModelRef, text: string): NarrowHold | undefined {
		const upstream = modelUpstream(model.id);
		const named = failureUpstream(text);
		if (!upstream || (named !== undefined && named !== upstream)) return undefined;
		const gateway = this.registry.getAll().some((entry) => {
			if (entry.provider !== model.provider) return false;
			const other = modelUpstream(entry.id);
			return other !== undefined && other !== upstream;
		});
		if (named) return gateway ? { kind: "upstream", name: named, inferred: false } : undefined;
		if (SHARED_LIMIT.test(text)) return undefined;
		const family = modelFamilyOf(model.id);
		if (family && WEEKLY_LIMIT.test(text) && !isBillingErrorMessage(text)) {
			// A gateway catalog alone does not turn a configured family-only walk into a vendor probe (#4577).
			const siblings = gateway ? this.chain().filter((entry) => entry.provider === model.provider) : [];
			if (
				!gateway ||
				(siblings.some((entry) => {
					const other = modelFamilyOf(entry.id);
					return other !== undefined && other !== family;
				}) &&
					siblings.every((entry) => modelUpstream(entry.id) === upstream))
			) {
				return { kind: "family", name: family, inferred: true, gatewayUpstream: gateway ? upstream : undefined };
			}
		}
		return gateway ? { kind: "upstream", name: upstream, inferred: true } : undefined;
	}

	private clearUpstreamHolds(provider: string): void {
		const prefix = upstreamKey(provider, "");
		for (const key of [...this.upstreamErrors.keys()]) {
			if (!key.startsWith(prefix)) continue;
			this.cooldowns.clear(key);
			this.upstreamErrors.delete(key);
		}
	}

	/** A family hold and its pending probe go wherever the provider's own holds go (senpi#5596). */
	private clearFamilyHolds(provider: string): void {
		const prefix = familyKey(provider, "");
		for (const key of [...this.familyErrors.keys()]) {
			if (!key.startsWith(prefix)) continue;
			this.cooldowns.clear(key);
			this.familyErrors.delete(key);
		}
		this.pendingProbes.delete(provider);
		this.widenedFamilies.delete(provider);
	}
}

function accountKey(provider: string): string {
	// This is a provider-name approximation. Pooled slots can reset earlier than the last surfaced account error;
	// a response the provider serves, or an explicit /model selection, releases it.
	return `account:${provider}`;
}

function matchesHold(hold: NarrowHold, model: ModelRef): boolean {
	const name = hold.kind === "family" ? modelFamilyOf(model.id) : modelUpstream(model.id);
	return name === hold.name || (hold.inferred && name === undefined);
}

function holdKey(provider: string, hold: NarrowHold): string {
	return hold.kind === "family" ? familyKey(provider, hold.name) : upstreamKey(provider, hold.name);
}

function upstreamKey(provider: string, upstream: string): string {
	return `upstream:${provider}:${upstream}`;
}

function familyKey(provider: string, family: string): string {
	return `family:${provider}:${family}`;
}

function entryKey(model: ModelRef): string {
	return `exhausted:${model.provider}/${model.id}`;
}
