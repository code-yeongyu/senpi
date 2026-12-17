import type { SdkErrorKind } from "./errors.ts";

export type ProviderAccountsChangedEvent = {
	readonly type: "accounts_changed";
	readonly provider: string;
	/** Only a successful login or an explicit block reset invalidates session holds. */
	readonly remedy?: "login" | "reset";
};

export type ProviderAccountFailoverEvent = {
	readonly type: "failover";
	readonly provider: string;
	readonly from: string;
	readonly to: string;
	readonly reason: SdkErrorKind;
	/** Set when the switch happened on a request without a session (a background request such as speculative compaction). */
	readonly background?: true;
};

/** An account's sign-in ends soon: only a new sign-in renews it (senpi#5350). */
export type ProviderAccountSignInEndingEvent = {
	readonly type: "sign_in_ending";
	readonly provider: string;
	readonly account: string;
	readonly endsAt: number;
};

export type ProviderAccountEvent =
	| ProviderAccountsChangedEvent
	| ProviderAccountFailoverEvent
	| ProviderAccountSignInEndingEvent;

type ProviderAccountEventListener = (event: ProviderAccountEvent) => void;

const listeners = new Set<ProviderAccountEventListener>();

export function subscribeProviderAccountEvents(listener: ProviderAccountEventListener): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

export function emitProviderAccountsChanged(provider: string, remedy?: ProviderAccountsChangedEvent["remedy"]): void {
	emit({ type: "accounts_changed", provider, ...(remedy === undefined ? {} : { remedy }) });
}

export function emitProviderAccountFailover(
	provider: string,
	from: string,
	to: string,
	reason: SdkErrorKind,
	background = false,
): void {
	emit({ type: "failover", provider, from, to, reason, ...(background ? { background: true as const } : {}) });
}

export function emitProviderAccountSignInEnding(provider: string, account: string, endsAt: number): void {
	emit({ type: "sign_in_ending", provider, account, endsAt });
}

function emit(event: ProviderAccountEvent): void {
	for (const listener of listeners) listener(event);
}
