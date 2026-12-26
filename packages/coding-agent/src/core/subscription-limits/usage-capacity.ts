/**
 * Whether usage the provider reported AFTER a limit hold began shows the account can serve again (senpi#6536).
 * A provider can lift a limit before the reset it stated (a usage reset the user redeemed); the stated reset is
 * then only a ceiling. Only a reading newer than the hold counts, every account window must be under its
 * limit, past its reset, or covered by the Codex plan verdict. Empty or failed readings say nothing. An expired access
 * token is no failed reading: the windows beside it stand, and a refused account gets no turn to renew the token.
 */
import { type AccountLimits, TOKEN_EXPIRED } from "./limit-store.ts";
import { isAccountWindow, type LimitWindow } from "./limit-windows.ts";

export function accountWindowsSince(limits: AccountLimits, since: number): readonly LimitWindow[] {
	return (limits.error === undefined || limits.error === TOKEN_EXPIRED) && Date.parse(limits.reportedAt) > since
		? limits.windows.filter(isAccountWindow)
		: [];
}

export function usageShowsCapacity(limits: AccountLimits, since: number, now: number): boolean {
	const windows = accountWindowsSince(limits, since);
	return (
		windows.length > 0 &&
		windows.every((window) => {
			if (window.usedPercent < 100) return true;
			if (
				limits.provider === "chatgpt-subscription" &&
				limits.codexPlanAllowed === true &&
				(window.id === "codex:primary" || window.id === "codex:secondary")
			)
				return true;
			const resetsAt = window.resetsAt === undefined ? Number.NaN : Date.parse(window.resetsAt);
			return Number.isFinite(resetsAt) && resetsAt <= now;
		})
	);
}

/** The accounts of `provider` whose reported usage, newer than `since`, shows they can serve again. */
export function accountsWithCapacity(
	snapshot: readonly AccountLimits[],
	provider: string,
	since: number,
	now: number,
): string[] {
	return snapshot
		.filter((limits) => limits.provider === provider && usageShowsCapacity(limits, since, now))
		.map((limits) => limits.account);
}
