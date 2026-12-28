import { OAuthReauthorizationRequiredError } from "../utils/oauth-refresh-error.ts";
import { refreshContinuity } from "./oauth-refresh-continuity.ts";
import { findFlatOAuthSlot, mergeRefreshed, mergeRefreshedSlot, withoutPendingRefresh } from "./pool/slots.ts";
import type { Credential, CredentialStore, OAuthCredential } from "./types.ts";

/**
 * When the token endpoint refuses the refresh grant, remove that dead refresh token from storage so it is
 * never sent again (senpi#5033). The write compares on the refused token: an account another writer rotated
 * or signed out meanwhile keeps what it holds now. Any other failure leaves storage untouched.
 * `interruptedAccount` keeps the mark of a cut-off renewal, bound to what is left of the account, so every later
 * attempt can say why the sign-in is gone. The access token stays too: a provider that names an account by it finds the
 * account again at the next sign-in.
 */
export async function forgetRefusedRefresh(
	credentials: CredentialStore,
	providerId: string,
	slotName: string | undefined,
	refused: OAuthCredential,
	view: (credential: Credential | undefined) => OAuthCredential | undefined,
	failure: unknown,
	interruptedAccount?: string,
): Promise<void> {
	if (!(failure instanceof OAuthReauthorizationRequiredError)) return;
	try {
		await credentials.modify(providerId, async (stored) => {
			const account = view(stored);
			if (stored?.type !== "oauth" || account?.refresh !== refused.refresh) return undefined;
			const cleared: OAuthCredential = { ...account, refresh: "" };
			const next =
				slotName === undefined ? mergeRefreshed(stored, cleared) : mergeRefreshedSlot(stored, slotName, cleared);
			if (interruptedAccount !== undefined && next.type === "oauth") {
				const mark = await refreshContinuity(cleared, cleared);
				return { ...next, pendingOAuthRefresh: { ...stored.pendingOAuthRefresh, [interruptedAccount]: mark } };
			}
			const name = slotName ?? findFlatOAuthSlot(stored)?.name;
			return name === undefined ? next : withoutPendingRefresh(next, name);
		});
	} catch {
		// The refusal is what the caller must see; the next refresh compares against the same token again.
		console.warn(
			"OAuth refused refresh token not cleared",
			JSON.stringify({ provider: providerId, ...(slotName ? { slot: slotName } : {}) }),
		);
	}
}
