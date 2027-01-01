import { operationSignal, raceWithAbortSignal } from "../utils/abort.ts";
import { ModelsError } from "../utils/models-error.ts";
import { captureOAuthRefreshes } from "./oauth-refresh.ts";
import { listSlots, projectSlot, type PooledCredential } from "./pool/slots.ts";
import type {
	AuthOperationOptions,
	Credential,
	CredentialInfo,
	CredentialStore,
	LogoutOptions,
	OAuthAuth,
	OAuthCredential,
	OAuthRevocationResult,
} from "./types.ts";

function staleLogin(providerId: string): ModelsError {
	return new ModelsError(
		"stale_login",
		`The ${providerId} sign-in changed since it was shown; nothing was signed out`,
	);
}

/** A sign-out named an account the provider does not hold; nothing changed and nothing was revoked (senpi#5107). */
export class UnknownCredentialAccountError extends ModelsError {
	readonly slotId: string;

	constructor(providerId: string, slotId: string) {
		super("auth", `No ${providerId} account named '${slotId}'; nothing was signed out`);
		this.name = "UnknownCredentialAccountError";
		this.slotId = slotId;
	}
}

/** Throw `stale_login` unless `current` is the sign-in `expectedLoginId` names; call it inside the store's write. */
export function assertExpectedLogin(
	providerId: string,
	current: Credential | undefined,
	expectedLoginId: string | undefined,
): void {
	if (expectedLoginId !== undefined && current?.loginId !== expectedLoginId) throw staleLogin(providerId);
}

/** Remove the entry; with `expectedLoginId`, only while it is still that sign-in (senpi#7406). */
export async function deleteStored(
	credentials: CredentialStore,
	providerId: string,
	expectedLoginId: string | undefined,
	options?: AuthOperationOptions,
): Promise<void> {
	if (expectedLoginId === undefined) return credentials.delete(providerId, options);
	if (!(await credentials.deleteLogin?.(providerId, expectedLoginId, options))) throw staleLogin(providerId);
}

/** Clear session secrets without discarding the registration's non-secret metadata: what a sign-out leaves behind. */
export function clearTokens<T extends object>(credential: T) {
	const cleared = { ...credential, access: "", refresh: "", expires: 0, signedOut: true };
	Reflect.deleteProperty(cleared, "idToken");
	return cleared;
}

/** Token fields used to match an older flat duplicate against a signed-out pooled slot. */
export interface OAuthSignOutTokenMatch {
	readonly access?: string;
	readonly refresh?: string;
}

export interface SignOutOAuthEntryResult {
	readonly next: PooledCredential;
	readonly targets: OAuthCredential[];
	readonly cleared: boolean;
}

function mirrorsFlatOAuth(credential: PooledCredential, tokens: OAuthSignOutTokenMatch): boolean {
	if (credential.type !== "oauth") return false;
	return (
		(typeof tokens.access === "string" && tokens.access !== "" && tokens.access === credential.access) ||
		(typeof tokens.refresh === "string" && tokens.refresh !== "" && tokens.refresh === credential.refresh)
	);
}

function revocationTargetKey(target: OAuthCredential): string | undefined {
	if (!target.refresh) return undefined;
	const clientId = typeof target.clientId === "string" ? target.clientId.trim() : "";
	const keyringId = typeof target.keyringId === "string" ? target.keyringId : "";
	return JSON.stringify([target.refresh, clientId, keyringId]);
}

/**
 * Pure sign-out reducer shared by primary entries and shadowed legacy-key duplicates.
 *
 * When `slotIds` is undefined, every slot and the flat top-level projection are cleared.
 * When `slotIds` names specific slots, matching pooled slots are cleared; a flat entry
 * (no `accounts` list) is treated as slot `"default"` and also matches `matchTokens` so
 * an older flat duplicate of a pooled slot is signed out with it.
 *
 * The flat top-level projection is cleared when it mirrors a cleared slot (non-empty
 * `access` OR `refresh`) or when no surviving active sibling remains in `accounts`.
 */
export function signOutOAuthEntry(
	current: PooledCredential,
	slotIds: ReadonlySet<string> | undefined,
	matchTokens: readonly OAuthSignOutTokenMatch[] = [],
): SignOutOAuthEntryResult {
	if (current.type !== "oauth") return { next: current, targets: [], cleared: false };
	const hasPool = Array.isArray(current.accounts) && current.accounts.length > 0;
	const allSlots = listSlots(current);
	const slots = slotIds === undefined ? allSlots : allSlots.filter((slot) => slotIds.has(slot.name));
	const matched =
		slots.length > 0
			? slots
			: slotIds !== undefined && !hasPool && matchTokens.some((tokens) => mirrorsFlatOAuth(current, tokens))
				? allSlots
				: [];
	if (!matched.length) return { next: current, targets: [], cleared: false };

	const targets: OAuthCredential[] = [];
	for (const slot of matched) {
		const projected = projectSlot(current, slot.name);
		if (projected?.type === "oauth") targets.push({ ...projected, ...slot });
	}
	if (slotIds === undefined && hasPool && current.refresh) {
		const flatKey = revocationTargetKey(current);
		if (flatKey !== undefined && !targets.some((target) => revocationTargetKey(target) === flatKey)) {
			const { accounts: _accounts, pinned: _pinned, order: _order, ...flat } = current;
			targets.push(flat);
		}
	}

	const names = new Set(matched.map((slot) => slot.name));
	const accounts = Array.isArray(current.accounts)
		? current.accounts.map((slot) => (names.has(slot.name) ? clearTokens(slot) : slot))
		: undefined;
	const active = accounts?.find((slot) => slot.signedOut !== true && slot.access && slot.refresh);
	const clearTopLevel =
		slotIds === undefined ||
		!hasPool ||
		matched.some((slot) => mirrorsFlatOAuth(current, slot)) ||
		(accounts !== undefined && !active);
	let next: PooledCredential = clearTopLevel ? clearTokens(current) : { ...current };
	if (accounts) {
		next = { ...next, accounts };
		// Keep the legacy flat projection on a surviving signed-in sibling, if one exists.
		if (next.signedOut === true && active) {
			next = { ...next, ...active, signedOut: false };
		}
	}
	return { next, targets, cleared: true };
}

/** Capture and clear atomically before network work, so later logins are not cleared. */
export async function revokeStoredOAuth(
	credentials: CredentialStore,
	providerId: string,
	oauth: OAuthAuth,
	options?: LogoutOptions,
): Promise<OAuthRevocationResult | undefined> {
	const revoke = oauth.revoke;
	if (!revoke) return undefined;
	let handled = false;
	const slotIds = options?.slotId === undefined ? undefined : new Set([options.slotId]);
	let primaryMatchTokens: OAuthSignOutTokenMatch[] = [];
	const targets: OAuthCredential[] = [];
	const seenTargets = new Set<string>();
	const recordTargets = (entries: readonly OAuthCredential[]) => {
		for (const entry of entries) {
			const key = revocationTargetKey(entry);
			if (key !== undefined) {
				if (seenTargets.has(key)) continue;
				seenTargets.add(key);
			}
			targets.push(entry);
		}
	};
	let refreshes = Promise.resolve(true);
	const settleRefreshes = captureOAuthRefreshes(credentials, providerId);
	const applySignOut = async (
		current: PooledCredential | undefined,
		context: { isShadow: boolean },
	): Promise<Credential | null | undefined> => {
		if (!context.isShadow) {
			assertExpectedLogin(providerId, current, options?.expectedLoginId);
			if (current?.type !== "oauth") return undefined;
			handled = true;
			const outcome = signOutOAuthEntry(current, slotIds);
			if (!outcome.cleared) {
				if (options?.slotId !== undefined) throw new UnknownCredentialAccountError(providerId, options.slotId);
				return undefined;
			}
			primaryMatchTokens = outcome.targets.map(({ access, refresh }) => ({ access, refresh }));
			recordTargets(outcome.targets);
			return outcome.next;
		}
		if (!handled || current === undefined) return undefined;
		if (current.type !== "oauth") return slotIds === undefined ? null : undefined;
		const outcome = signOutOAuthEntry(current, slotIds, primaryMatchTokens);
		if (!outcome.cleared) return undefined;
		recordTargets(outcome.targets);
		return outcome.next;
	};
	// Deliberately not cancellable: even an interrupted remote revoke must clear locally.
	// Slot selection, shadow clearing, and their token snapshots share the same lock as refresh writes.
	const write = credentials.modifyWithShadows
		? credentials.modifyWithShadows(providerId, applySignOut)
		: credentials.modify(providerId, async (current) => {
				const next = await applySignOut(current, { isShadow: false });
				return next === null ? undefined : next;
			});
	await write.finally(() => {
		// Include exchanges admitted until the store publishes the cleared slot.
		// Later exchanges re-read the clear; earlier ones lose their CAS.
		refreshes = settleRefreshes();
	});
	if (!handled) return undefined;
	let result: OAuthRevocationResult = {
		status: targets.length ? "revoked" : "remote_revocation_unconfirmed",
	};
	for (const target of targets) {
		if (!target.refresh) {
			result = { status: "remote_revocation_unconfirmed" };
			continue;
		}
		try {
			const revoked = await revoke(target, options);
			if (revoked.status !== "revoked") result = revoked;
		} catch {
			result = { status: "remote_revocation_unconfirmed" };
		}
	}
	if (!(await refreshes)) result = { status: "remote_revocation_unconfirmed" };
	return result;
}

/**
 * Default in-memory credential store. Apps inject persistent stores.
 * Keyed by `Provider.id`, one entry per provider (possibly a pooled one);
 * see `CredentialStore`.
 * Writes are serialized per provider through a promise chain.
 */
export class InMemoryCredentialStore implements CredentialStore {
	private credentials = new Map<string, Credential>();
	private chains = new Map<string, Promise<unknown>>();

	/** Serialize tasks per provider id without releasing the chain before active work settles. */
	private enqueue<T>(providerId: string, task: () => Promise<T>, options?: AuthOperationOptions): Promise<T> {
		const signal = operationSignal(options?.signal);
		const previous = this.chains.get(providerId) ?? Promise.resolve();
		const queued = (async () => {
			await previous.catch(() => {});
			signal.throwIfAborted();
			return task();
		})();
		const tail = queued.catch(() => {});
		this.chains.set(providerId, tail);
		void tail.then(() => {
			if (this.chains.get(providerId) === tail) this.chains.delete(providerId);
		});
		return raceWithAbortSignal(queued, signal);
	}

	async read(providerId: string, options?: AuthOperationOptions): Promise<Credential | undefined> {
		options?.signal?.throwIfAborted();
		return this.credentials.get(providerId);
	}

	async list(options?: AuthOperationOptions): Promise<readonly CredentialInfo[]> {
		options?.signal?.throwIfAborted();
		return [...this.credentials].map(([providerId, credential]) => ({ providerId, type: credential.type }));
	}

	modify(
		providerId: string,
		fn: (current: Credential | undefined) => Promise<Credential | undefined>,
		options?: AuthOperationOptions,
	): Promise<Credential | undefined> {
		return this.enqueue(
			providerId,
			async () => {
				const current = this.credentials.get(providerId);
				const next = await fn(current);
				options?.signal?.throwIfAborted();
				if (next !== undefined) this.credentials.set(providerId, next);
				return next ?? current;
			},
			options,
		);
	}

	delete(providerId: string, options?: AuthOperationOptions): Promise<void> {
		return this.enqueue(
			providerId,
			async () => {
				this.credentials.delete(providerId);
			},
			options,
		);
	}

	deleteLogin(providerId: string, loginId: string, options?: AuthOperationOptions): Promise<boolean> {
		return this.enqueue(
			providerId,
			async () => this.credentials.get(providerId)?.loginId === loginId && this.credentials.delete(providerId),
			options,
		);
	}
}
