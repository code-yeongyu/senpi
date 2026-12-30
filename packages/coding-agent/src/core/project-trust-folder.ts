import { knownTrustKeys } from "./linked-worktree-checkout.ts";
import {
	type ProjectTrustNearestEntry,
	ProjectTrustStore,
	type SavedProjectTrust,
	savedTrustOf,
} from "./trust-manager.ts";
import { hasTrustRequiringProjectResourcesAsync } from "./trust-requiring-resources.ts";
import { decidingWriteSince, projectTrustKey, trustStoreWriteSequence, withdrawalIn } from "./trust-store-write-log.ts";

/**
 * What the trust store held for the folder at one look: its revision (`undefined`: not read, so the next look reads),
 * and what the nearest entry says (`null`: there is none).
 */
interface StoreLook {
	readonly revision: string | undefined;
	readonly decision: SavedProjectTrust;
}

/**
 * What the store held for the folder when the session's trust was decided: what is saved for it (`null`: nothing),
 * `"unreadable"` (that read failed), or `undefined` (not read: the first look is the basis, and withdraws nothing).
 */
export type ProjectTrustBasis = SavedProjectTrust | "unreadable" | undefined;

/**
 * The folder a settings manager decides trust for, and the cached facts that can withdraw that trust. Reading the cache
 * never touches the disk; `refreshStore()` refreshes it asynchronously, and every gated action awaits one first.
 */
export class ProjectTrustFolder {
	readonly cwd: string;
	readonly agentDir: string;
	/** The folder held nothing that asks for a decision at open and nobody decided: untrusted, and nothing was asked. */
	#vacuous: boolean;
	#seenWrites = trustStoreWriteSequence();
	/** The folder whose entry decided at `#seenWrites` (`null`: nothing was saved; `undefined`: not known before a look). */
	#decidedAt: string | null | undefined;
	/** The folder as the trust store keys it, fixed at open so the first read already matches a saved decision. */
	readonly #key: string;
	readonly #store: ProjectTrustStore;
	/**
	 * The latest successful look at the store; the first is the decision the session's trust was read at, or nothing when
	 * that decision is not known (the first look becomes it).
	 */
	#storeLook: StoreLook | undefined;
	/** The look in progress; every `refreshStore()` runs after the one before it. */
	#looking: Promise<void> = Promise.resolve();
	/** The last look at the store failed: no saved decision is known, so nothing it decides is trusted until one succeeds. */
	#unreadable = false;
	/** The "Do not trust" or `no_inherit` a look found saved since the one before it; taken by `takeStoreWithdrawal()`. */
	#storeWithdrawal: ProjectTrustNearestEntry | undefined;

	/**
	 * A "Do not trust" or `no_inherit` saved after `basis` withdraws the trust at the next look, while one already in it
	 * does not (a trust given for the session over it). Nothing is read here: the folder only compares later, asynchronous
	 * looks with it.
	 */
	constructor(cwd: string, agentDir: string, vacuous: boolean, basis: ProjectTrustBasis) {
		this.cwd = cwd;
		this.#key = projectTrustKey(cwd);
		this.agentDir = agentDir;
		this.#vacuous = vacuous;
		this.#store = new ProjectTrustStore(agentDir);
		// An unreadable store decides nothing: untrusted until a look reads it.
		this.#unreadable = basis === "unreadable";
		this.#storeLook =
			basis === undefined ? undefined : { revision: undefined, decision: basis === "unreadable" ? null : basis };
	}

	get vacuous(): boolean {
		return this.#vacuous;
	}

	/** A trust decision was made: the trust is no longer vacuous, so new folder content no longer asks for one. */
	decided(): void {
		this.#vacuous = false;
	}

	/** Cached: the last look at the trust store failed, so the trust it backs is not known. */
	get unreadable(): boolean {
		return this.#unreadable;
	}

	/** What the last look found saved for the folder; `undefined` before the first one. */
	get saved(): SavedProjectTrust | undefined {
		return this.#storeLook?.revision === undefined ? undefined : this.#storeLook.decision;
	}

	/**
	 * In memory: the "Do not trust" or `no_inherit` saved for the folder in this process since the last call, or found by
	 * the last `refreshStore()`, whichever process saved it. Once a look has shown that a linked worktree has no entry of its
	 * own, one saved for its main checkout counts as well.
	 */
	takeStoreWithdrawal(): ProjectTrustNearestEntry | undefined {
		const keys = this.#decidedAt === undefined ? [this.#key] : knownTrustKeys(this.#key);
		const write = decidingWriteSince(keys, this.#seenWrites, this.#decidedAt);
		if (write !== undefined) this.#decidedAt = write.path;
		const against = write !== undefined && withdrawalIn(write.decision) !== undefined;
		const withdrawal = against
			? { path: write.path, decision: write.decision === false ? false : null }
			: this.#storeWithdrawal;
		this.#storeWithdrawal = undefined;
		this.#seenWrites = trustStoreWriteSequence();
		return withdrawal;
	}

	/**
	 * Looks at the trust store again, asynchronously: when its revision moved since the last look (a write by any process
	 * or engine copy), the folder's nearest decision is read anew, and a "Do not trust" that was not there at the last look
	 * withdraws the trust at the next read. A failed look rejects, so the gate awaiting it refuses, and leaves the folder
	 * `unreadable` until a look succeeds; the next look still compares with the last successful one, so a "Do not trust"
	 * saved across a failed look is seen.
	 */
	async refreshStore(): Promise<void> {
		const look = this.#looking
			.then(() => this.#lookAtStore(this.#storeLook))
			.then(
				(current) => {
					this.#storeLook = current;
					this.#unreadable = false;
				},
				(error: unknown) => {
					this.#unreadable = true;
					throw error;
				},
			);
		// The next look only waits for this one; this look's failure is reported to its own caller below.
		this.#looking = look.catch(() => undefined);
		await look;
	}

	/** The store as it is now, compared with `previous`: a withdrawal that was not there ends the trust. */
	async #lookAtStore(previous: StoreLook | undefined): Promise<StoreLook> {
		if (previous?.revision !== undefined && previous.revision === (await this.#store.revision())) return previous;
		const writes = trustStoreWriteSequence();
		const { revision, entry } = await this.#store.readNearestEntry(this.#key);
		const decision = savedTrustOf(entry);
		// Writes this folder took in while the store was read are newer than what the read found.
		if (this.#seenWrites <= writes) this.#decidedAt = entry === null ? null : entry.path;
		if (previous !== undefined && previous.decision !== decision) {
			if (entry !== null && withdrawalIn(decision) !== undefined) this.#storeWithdrawal = entry;
		}
		return { revision, decision };
	}

	/** Looks at the folder asynchronously: true when it is still vacuous and now holds content that asks for a decision. */
	async probe(): Promise<boolean> {
		if (!this.#vacuous) return false;
		const asks = await hasTrustRequiringProjectResourcesAsync(this.cwd, this.agentDir);
		// A decision made while the probe ran wins over what it found.
		return this.#vacuous && asks;
	}
}
