const PROVIDER_REQUEST_REFUSED = "ProviderRequestRefusedError";

/**
 * Thrown by a `before_provider_request` handler to refuse the request. The runner rethrows it instead of reporting the
 * throw and sending the request anyway, so the request never leaves and the turn ends with this error. An extension
 * that must hold every provider call to a policy (omo#10378's delegation allowlist) gates the final dispatch with it.
 * It is recognized by `name`, so an extension bundled with its own copy of this class refuses the same way.
 */
export class ProviderRequestRefusedError extends Error {
	constructor(message: string) {
		super(message);
		this.name = PROVIDER_REQUEST_REFUSED;
	}
}

/**
 * Capability an extension checks at registration before it relies on refusal: an engine that exports this value runs
 * `before_provider_request` for every provider request it sends (main turns, fallback, compaction and branch summaries,
 * probe-back, title, keepalive, `look_at`, `/btw`, widget authoring, the Claude subscription and Devin lanes) and stops
 * a request whose handler throws a refusal. An engine without it may send a refused request, so a policy that must
 * hold should refuse to start instead (senpi#8465).
 */
export const PROVIDER_REQUEST_REFUSAL_CAPABILITY = "before-provider-request-refusal/v1";

/** Matches on `name` alone, so a refusal from another realm or a plain object with that name fails closed. */
export function isProviderRequestRefusal(error: unknown): error is Error {
	if (typeof error !== "object" || error === null) return false;
	try {
		return (error as { name?: unknown }).name === PROVIDER_REQUEST_REFUSED;
	} catch {
		return false;
	}
}
