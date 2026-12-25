/**
 * Polls each signed-in subscription account's usage endpoint into the process's limit store (senpi#3684),
 * so `get_subscription_limits`, the `subscription_limits` record and `pi.getSubscriptionLimits()` carry an
 * account's windows before its first turn. Turns keep reporting through the same store (response headers,
 * the Claude SDK `rate_limit_event`); a poll replaces an account's window set, a turn updates windows in it.
 * Every process on the machine shares one cache file, so a machine makes one request per account per
 * interval however many sessions are open.
 */
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { AuthStorage } from "../auth-storage.ts";
import { readClaudeCliKeychainToken } from "../extensions/builtin/anthropic-subscription/claude-cli-keychain.ts";
import { type SubscriptionLimitStore, subscriptionLimits, TOKEN_EXPIRED } from "./limit-store.ts";
import {
	listPollAccounts,
	listUnaskableAccounts,
	type PollAccount,
	SIGN_IN_NEEDED,
	type UnaskableAccount,
	type UnreadReason,
} from "./usage-accounts.ts";
import {
	type CachedReading,
	claimedBy,
	isClaimed,
	isDue,
	readUsageCache,
	type UsageCacheFile,
	usageKey,
	withClaims,
	withResults,
	writeUsageCache,
} from "./usage-cache.ts";
import { fetchUsageJson, readUsage, type UsageFetch, UsageHttpError, type UsageProvider } from "./usage-endpoints.ts";

/** Claude's numbers move in five-hour blocks and its endpoint is the stricter one, so it is read half as often. */
const POLL_INTERVAL_MS: Readonly<Record<UsageProvider, number>> = {
	"anthropic-subscription": 300_000,
	"chatgpt-subscription": 150_000,
};
const TICK_MS = 30_000;
/** A person's turn on a held provider re-reads its accounts' usage at most this often (senpi#6536). */
const REFRESH_MIN_AGE_MS = 60_000;
const MAX_BACKOFF_MS = 60 * 60_000;
/** A person's account list looks again at an account it has nothing current to show for at most this often. */
const FILL_MIN_AGE_MS = 10_000;
/** How long an account list waits for that look. */
const FILL_WAIT_MS = 3_000;
/** Intervals to wait before asking again about a login only `/login` can fix. */
const SIGNED_OUT_INTERVALS = 5;

/** How far this process is with the signed-in accounts' usage, beside the store's records (senpi#9661). */
export interface UsageReadings {
	/** `reading` while an account's first look is not through; `failed` when the looks themselves cannot run. */
	readonly state: "reading" | "finished" | "failed";
	readonly reason?: "not_polling" | "accounts_unreadable" | "poll_failed";
	/** Stored accounts without a record in the store. Names only. */
	readonly unread: readonly {
		readonly provider: UsageProvider;
		readonly account: string;
		readonly reason: UnreadReason;
	}[];
}

export interface UsagePollerDeps {
	readonly store: SubscriptionLimitStore;
	readonly cachePath: string;
	readonly listAccounts: () => Promise<PollAccount[]>;
	/** The stored accounts `listAccounts` leaves out. */
	readonly listUnaskable?: () => Promise<UnaskableAccount[]>;
	/** Why the accounts listed last are not known to be all: the account store could not be read, or is still locked. */
	readonly accountsUnsure?: () => "unreadable" | "locked" | undefined;
	readonly fetch: UsageFetch;
	readonly now: () => number;
}

export class UsagePoller {
	readonly #deps: UsagePollerDeps;
	/** The cached reading each account last handed the store, so an unchanged reading is not re-announced. */
	readonly #adopted = new Map<string, number>();
	#pass: Promise<void> | undefined;
	/** What the latest pass knew; undefined before the first one listed the accounts. */
	#seen:
		| {
				readonly accounts: ReadonlyMap<string, PollAccount>;
				readonly unaskable: readonly UnaskableAccount[];
				readonly cached: UsageCacheFile["accounts"];
		  }
		| undefined;
	#failure: "accounts_unreadable" | "poll_failed" | undefined;

	constructor(deps: UsagePollerDeps) {
		this.#deps = deps;
	}

	/**
	 * One pass: adopt what siblings already read, fetch what is due and claimed by this process, publish. `refresh`
	 * also makes that provider's accounts due when their reading is at least REFRESH_MIN_AGE_MS old (senpi#6536).
	 */
	async pollOnce(
		signal: AbortSignal = new AbortController().signal,
		refresh?: { readonly provider: UsageProvider; readonly blankOnly?: true },
	): Promise<void> {
		while (this.#pass !== undefined) {
			// A scheduled tick can coalesce into a pass under way; a forced refresh must not, because its caller reads
			// the store as soon as it returns and the pass under way may have decided its due set before this ask.
			if (refresh === undefined) return;
			try {
				await this.#pass;
			} catch {
				// The caller of that pass reports its failure; this refresh runs a pass of its own.
			}
		}
		this.#pass = this.#poll(signal, refresh);
		try {
			await this.#pass;
			this.#failure = undefined;
		} catch (error) {
			this.#failure ??= "poll_failed";
			throw error;
		} finally {
			this.#pass = undefined;
		}
	}

	/** Answered from the latest pass, without a read of its own. */
	readings(): UsageReadings {
		const seen = this.#seen;
		const shown = new Set(this.#deps.store.snapshot().map((record) => usageKey(record.provider, record.account)));
		const unread = [
			...[...(seen?.accounts ?? [])].flatMap(([key, account]) =>
				shown.has(key)
					? []
					: [
							{
								provider: account.provider,
								account: account.account,
								reason: unreadReason(account, seen?.cached[key]),
							},
						],
			),
			...(seen?.unaskable ?? []).filter((account) => !shown.has(usageKey(account.provider, account.account))),
		];
		// An unreadable store lists no accounts instead of failing: that must never pass for "nobody is signed in".
		const unsure = this.#deps.accountsUnsure?.();
		const failure = this.#failure ?? (unsure === "unreadable" ? "accounts_unreadable" : undefined);
		if (failure !== undefined) return { state: "failed", reason: failure, unread };
		const listed = (seen?.accounts.size ?? 0) + (seen?.unaskable.length ?? 0) > 0;
		const reading =
			seen === undefined ||
			(unsure === "locked" && !listed) ||
			unread.some((account) => account.reason === "reading");
		return { state: reading ? "reading" : "finished", unread };
	}

	/**
	 * Looks now, for a person's account list, at the provider's accounts that have nothing current to show: a token
	 * renewed after the last look is used at once instead of at the next scheduled one. Joins a pass already under way.
	 * Answers false while a sibling process is still asking.
	 */
	async fill(provider: UsageProvider, signal?: AbortSignal): Promise<boolean> {
		await this.pollOnce(signal, { provider, blankOnly: true });
		const cache = readUsageCache(this.#deps.cachePath);
		const now = this.#deps.now();
		return !Object.keys(cache.fetching).some(
			(key) => key.startsWith(usageKey(provider, "")) && isClaimed(cache, key, now),
		);
	}

	async #poll(
		signal: AbortSignal,
		refresh: { readonly provider: UsageProvider; readonly blankOnly?: true } | undefined,
	): Promise<void> {
		const [accounts, unaskable] = await this.#list();
		const path = this.#deps.cachePath;
		const before = readUsageCache(path);
		this.#seen = { accounts, unaskable, cached: before.accounts };
		this.#adopt(before, accounts);
		const now = this.#deps.now();
		const due = [...accounts].flatMap(([key, account]) =>
			account.displayOnly !== true &&
			(isDue(before, key, now) ||
				(account.provider === refresh?.provider &&
					(refresh.blankOnly
						? isBlankDue(before, key, now, account.provider)
						: isDue(before, key, now, REFRESH_MIN_AGE_MS))))
				? [key]
				: [],
		);
		if (due.length === 0) return;
		const token = randomUUID();
		writeUsageCache(path, withClaims(before, due, now, token));
		const owned = claimedBy(readUsageCache(path), due, token);
		const results = new Map<string, CachedReading>();
		await Promise.all(
			owned.flatMap((key) => {
				const account = accounts.get(key);
				if (account === undefined) return [];
				return [this.#read(account, before.accounts[key], signal).then((reading) => results.set(key, reading))];
			}),
		);
		const after = withResults(readUsageCache(path), results, token);
		writeUsageCache(path, after);
		this.#seen = { accounts, unaskable, cached: after.accounts };
		this.#adopt(after, accounts);
	}

	async #list(): Promise<[ReadonlyMap<string, PollAccount>, readonly UnaskableAccount[]]> {
		try {
			const accounts = new Map((await this.#deps.listAccounts()).map((account) => [keyOf(account), account]));
			return [accounts, (await this.#deps.listUnaskable?.()) ?? []];
		} catch (error) {
			this.#failure = "accounts_unreadable";
			throw error;
		}
	}

	#adopt(cache: UsageCacheFile, accounts: ReadonlyMap<string, PollAccount>): void {
		for (const [key, account] of accounts) {
			const reading = cache.accounts[key];
			if (reading === undefined) continue;
			const reportedAt = new Date(reading.updatedAt);
			if (reading.pending !== true && this.#adopted.get(key) !== reading.updatedAt) {
				this.#adopted.set(key, reading.updatedAt);
				this.#deps.store.report(
					account.provider,
					account.account,
					reading.error !== undefined
						? { error: reading.error, reportedAt }
						: {
								windows: reading.windows,
								...(reading.codexPlanAllowed ? { codexPlanAllowed: true as const } : {}),
								...(reading.plan === undefined ? {} : { plan: reading.plan }),
								reportedAt,
							},
				);
			}
			// At the time of the look, so it shows beside an earlier turn's windows and what a turn reports later wins.
			if (reading.tokenExpiredAt !== undefined)
				this.#deps.store.report(account.provider, account.account, {
					error: TOKEN_EXPIRED,
					reportedAt: new Date(reading.tokenExpiredAt),
				});
		}
	}

	async #read(account: PollAccount, previous: CachedReading | undefined, signal: AbortSignal): Promise<CachedReading> {
		const interval = POLL_INTERVAL_MS[account.provider];
		const now = this.#deps.now();
		const credential = await account.access(signal);
		if (credential === undefined || "keychainUnreadable" in credential || "tokenExpired" in credential) {
			// Nothing to ask with yet: keep what is known and look again next interval, or, so that polls do not keep
			// raising a macOS Keychain prompt, after the longest backoff.
			const keychainUnreadable =
				credential !== undefined && "keychainUnreadable" in credential ? credential.keychainUnreadable : undefined;
			const tokenExpiredAt = credential !== undefined && "tokenExpired" in credential ? now : undefined;
			return {
				...(previous ?? { windows: [], updatedAt: now, pending: true }),
				keychainUnreadable,
				tokenExpiredAt,
				nextAt: now + (keychainUnreadable ? MAX_BACKOFF_MS : interval),
			};
		}
		if ("error" in credential) {
			return { windows: [], error: credential.error, updatedAt: now, nextAt: now + SIGNED_OUT_INTERVALS * interval };
		}
		try {
			const reading = await readUsage(account.provider, credential.access, this.#deps.fetch);
			return { ...reading, updatedAt: now, nextAt: now + interval };
		} catch (error) {
			const failure = describeFailure(error, interval);
			return {
				windows: [],
				error: failure.error,
				updatedAt: now,
				nextAt: now + Math.min(failure.waitMs, MAX_BACKOFF_MS),
			};
		}
	}
}

/**
 * An account without current windows, last looked at long enough ago, and not one that would raise a Keychain prompt.
 * An empty reading, or one older than an interval, whose next look is still ahead was postponed without asking, for
 * example by a running older version that cannot read the Keychain. A refused account keeps its backoff.
 */
function isBlankDue(cache: UsageCacheFile, key: string, now: number, provider: UsageProvider): boolean {
	const reading = cache.accounts[key];
	if (reading === undefined || reading.keychainUnreadable || isClaimed(cache, key, now)) return false;
	const interval = POLL_INTERVAL_MS[provider];
	const postponed = reading.windows.length === 0 || now - reading.updatedAt >= interval;
	if (reading.tokenExpiredAt === undefined && (reading.error !== undefined || !postponed)) return false;
	return now >= reading.nextAt - interval + FILL_MIN_AGE_MS;
}

/** A token renewed after a look that found none is asked with next, so that account counts as being read. */
function unreadReason(account: PollAccount, reading: CachedReading | undefined): UnreadReason {
	if (reading === undefined) return "reading";
	// Answered, but with no limits to show: the store keeps no record of that.
	if (reading.pending !== true) return "no_limits";
	if (reading.keychainUnreadable) return "keychain_unreadable";
	if (account.expired === undefined) return "no_token";
	return account.expired() ? "token_expired" : "reading";
}

function keyOf(account: PollAccount): string {
	return usageKey(account.provider, account.account);
}

/** A 429 with `retry-after: 0` means the window is about to roll, so only a positive header earns a long wait. */
function describeFailure(error: unknown, interval: number): { error: string; waitMs: number } {
	if (error instanceof UsageHttpError) {
		if (error.status === 401 || error.status === 403)
			return { error: SIGN_IN_NEEDED, waitMs: SIGNED_OUT_INTERVALS * interval };
		if (error.status === 429) return { error: "rate limited", waitMs: error.retryAfterMs ?? interval };
		return { error: `HTTP ${error.status}`, waitMs: error.retryAfterMs ?? 2 * interval };
	}
	const message = error instanceof Error ? error.message : String(error);
	return { error: /abort|timeout|timed out/i.test(message) ? "timed out" : "unreachable", waitMs: 2 * interval };
}

/**
 * What a forced re-read did: `refreshed` once a pass ran (a failed fetch keeps the last reading, and the store says
 * so), `unavailable` where nothing can read usage (print mode, `--offline`, a provider without a usage endpoint),
 * `timed_out` when a session isolate's host gave no answer within the usage read budget (senpi#8341).
 */
export type UsageRefreshOutcome = "refreshed" | "unavailable" | "timed_out";

export type UsageRefresher = (provider: UsageProvider) => Promise<UsageRefreshOutcome>;

let running:
	| {
			stop(): void;
			refresh(provider: UsageProvider): Promise<void>;
			fill(provider: UsageProvider): Promise<boolean>;
			readings(): UsageReadings;
	  }
	| undefined;
/** Serves a refresh where this process runs no poller: a session isolate forwards it to its host (senpi#3803). */
let served: UsageRefresher | undefined;

/**
 * Serves `refreshSubscriptionUsage` while this process runs no poller of its own. A session isolate installs a
 * forwarder to its host, whose poller feeds the host store that the isolate mirrors (senpi#3695), so the isolate's
 * re-read lands in its own store before the forwarded call resolves. Returns the uninstaller.
 */
export function serveSubscriptionUsageRefresh(refresher: UsageRefresher): () => void {
	served = refresher;
	return () => {
		if (served === refresher) served = undefined;
	};
}

/**
 * Re-reads `provider`'s account usage now instead of at the next interval, so a limit the provider lifted early
 * shows on the next turn a person starts (senpi#6536). This process's poller does the read; without one, the
 * installed refresher does (a session isolate's host). A failure keeps the last reading and never fails the turn.
 */
export async function refreshSubscriptionUsage(provider: string): Promise<UsageRefreshOutcome> {
	if (provider !== "anthropic-subscription" && provider !== "chatgpt-subscription") return "unavailable";
	if (running !== undefined) {
		await running.refresh(provider);
		return "refreshed";
	}
	return served === undefined ? "unavailable" : served(provider);
}

/** `get_subscription_limits`' `readings`; a process that polls nothing (print mode, `--offline`) says so. */
export function subscriptionUsageReadings(): UsageReadings {
	return running?.readings() ?? { state: "failed", reason: "not_polling", unread: [] };
}

/**
 * Has this process's poller look now at `provider`'s accounts with nothing current to show, for a person's account list.
 * Answers whether every look is over; false once `FILL_WAIT_MS` has passed or while a sibling process is asking.
 */
export async function fillSubscriptionUsage(provider: UsageProvider): Promise<boolean> {
	if (running === undefined) return true;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const late = new Promise<boolean>((resolve) => {
		timer = setTimeout(() => resolve(false), FILL_WAIT_MS);
	});
	try {
		return await Promise.race([running.fill(provider), late]);
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Starts the process's poller once (interactive and RPC modes; never print mode or `--offline`). The timer
 * is unref'd, so it never holds the process open; `report` receives a pass that failed as a whole.
 */
export function startSubscriptionUsagePolling(options: {
	readonly agentDir: string;
	readonly report: (message: string) => void;
}): { stop(): void } {
	if (running !== undefined) return running;
	const storage = AuthStorage.create(join(options.agentDir, "auth.json"));
	const sources = {
		env: (name: string) => process.env[name],
		now: Date.now,
		agentDir: options.agentDir,
		readClaudeCliKeychain: readClaudeCliKeychainToken,
	};
	const poller = new UsagePoller({
		store: subscriptionLimits,
		cachePath: join(options.agentDir, "subscription-usage.json"),
		listAccounts: async () => {
			const live = await listPollAccounts({ ...sources, store: storage });
			if (!storage.isCredentialStoreBusy()) return live;
			// Another process holds auth.json's lock, maybe to store a rotated token: take the names, not the tokens
			// (senpi#9434).
			await storage.readWhileBusy();
			const named = await listPollAccounts({ ...sources, store: { read: async (id) => storage.get(id) } });
			return [...named.map((account) => ({ ...account, displayOnly: true as const })), ...live];
		},
		listUnaskable: () => listUnaskableAccounts({ ...sources, store: { read: async (id) => storage.get(id) } }),
		accountsUnsure: () =>
			storage.getLoadError() !== undefined ? "unreadable" : storage.isCredentialStoreBusy() ? "locked" : undefined,
		fetch: fetchUsageJson,
		now: Date.now,
	});
	const controller = new AbortController();
	const tick = () =>
		void poller.pollOnce(controller.signal).catch((error: unknown) => {
			options.report(`senpi subscription limits: usage poll failed: ${String(error)}`);
		});
	tick();
	const timer = setInterval(tick, TICK_MS);
	timer.unref();
	running = {
		stop() {
			controller.abort();
			clearInterval(timer);
			running = undefined;
		},
		refresh: (provider) =>
			poller.pollOnce(controller.signal, { provider }).catch((error: unknown) => {
				options.report(`senpi subscription limits: usage refresh failed: ${String(error)}`);
			}),
		fill: (provider) =>
			poller.fill(provider, controller.signal).catch((error: unknown) => {
				options.report(`senpi subscription limits: usage refresh failed: ${String(error)}`);
				return true;
			}),
		readings: () => poller.readings(),
	};
	return running;
}
