import { ANTHROPIC_SUBSCRIPTION_PROVIDER_ID } from "./account-management.ts";
import { emitProviderAccountSignInEnding } from "./account-events.ts";

/** How long before a sign-in ends that the person is told to sign in again (senpi#5350). */
export const SIGN_IN_END_WARNING_MS = 3 * 24 * 60 * 60 * 1_000;

const warned = new Set<string>();

export function signInEndsSoon(endsAt: number, now: number): boolean {
	return endsAt - now <= SIGN_IN_END_WARNING_MS;
}

/** Announces an ending sign-in once per account and end time in this process; a new sign-in moves the end and warns again. */
export function noteSignInEnd(account: string, endsAt: number | undefined, now: number): void {
	if (endsAt === undefined || !signInEndsSoon(endsAt, now)) return;
	const key = account + "@" + endsAt;
	if (warned.has(key)) return;
	warned.add(key);
	emitProviderAccountSignInEnding(ANTHROPIC_SUBSCRIPTION_PROVIDER_ID, account, endsAt);
}
