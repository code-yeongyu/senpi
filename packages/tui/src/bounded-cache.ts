/**
 * Byte-bounded LRU caches that share one process-wide budget.
 *
 * Unit of every byte figure here (budgets, `sizeOf`, totals): an estimate of UTF-16 storage, 2 bytes per
 * code unit of every cached string (keys and values alike, summed over arrays), plus
 * `CACHE_ENTRY_OVERHEAD_BYTES` per entry. `sizeOf` returns the string part; the cache adds the overhead.
 */

const MIB = 1024 * 1024;
/** Shared budget in MiB of the unit above when `SENPI_TUI_CACHE_BUDGET_MB` is unset or not a number >= 0. */
const DEFAULT_CACHE_BUDGET_MB = 64;
/** Fixed cost added to every entry: its map slot, entry record and string headers. */
export const CACHE_ENTRY_OVERHEAD_BYTES = 64;

/**
 * The ledger lives on the process under this key (the pattern tui.ts uses for frame-line bytes), so every
 * copy of this module charges one budget and the memory report can read the totals structurally without
 * importing the renderer: `{ bytes, budgetBytes, caches: [{ name, entries, bytes, maxBytes }] }`.
 */
const CACHE_TOTALS_KEY = Symbol.for("senpi.tui.cache-totals");

interface CacheAccount {
	readonly name: string;
	entries: number;
	bytes: number;
	readonly maxBytes: number;
}

interface CacheLedger {
	bytes: number;
	readonly budgetBytes: number;
	readonly caches: CacheAccount[];
}

export interface BoundedCacheTotals {
	readonly name: string;
	readonly entries: number;
	readonly bytes: number;
	readonly maxBytes: number;
}

function budgetBytesFromEnvironment(): number {
	const configured = process.env.SENPI_TUI_CACHE_BUDGET_MB?.trim();
	const megabytes = configured ? Number(configured) : Number.NaN;
	return Math.floor((Number.isFinite(megabytes) && megabytes >= 0 ? megabytes : DEFAULT_CACHE_BUDGET_MB) * MIB);
}

/** Created by the first cache in the process, so the budget is read from the environment once. */
function cacheLedger(): CacheLedger {
	const existing: unknown = Reflect.get(globalThis, CACHE_TOTALS_KEY);
	if (
		typeof existing === "object" &&
		existing !== null &&
		typeof Reflect.get(existing, "bytes") === "number" &&
		typeof Reflect.get(existing, "budgetBytes") === "number" &&
		Array.isArray(Reflect.get(existing, "caches"))
	) {
		return existing as CacheLedger;
	}
	const created: CacheLedger = { bytes: 0, budgetBytes: budgetBytesFromEnvironment(), caches: [] };
	Reflect.set(globalThis, CACHE_TOTALS_KEY, created);
	return created;
}

/** Every cache charged to the shared budget, with its current entries and bytes. */
export function boundedCacheTotals(): ReadonlyArray<BoundedCacheTotals> {
	return cacheLedger().caches.map(({ name, entries, bytes, maxBytes }) => ({ name, entries, bytes, maxBytes }));
}

/**
 * One cache's charge against the shared process budget. `BoundedCache` holds one; a cache that keeps its
 * own storage (the generational width cache in utils.ts) holds one directly.
 */
export class CacheBudget {
	readonly #ledger = cacheLedger();
	readonly #account: CacheAccount;

	constructor(name: string, maxBytes: number) {
		this.#account = { name, entries: 0, bytes: 0, maxBytes };
		this.#ledger.caches.push(this.#account);
	}

	get bytes(): number {
		return this.#account.bytes;
	}

	/** How far `bytes` more would take the shared ledger past its budget; `0` or less means they fit. */
	overBudget(bytes: number): number {
		return this.#ledger.bytes + bytes - this.#ledger.budgetBytes;
	}

	charge(bytes: number, entries: number): void {
		this.#account.bytes += bytes;
		this.#account.entries += entries;
		this.#ledger.bytes += bytes;
	}

	release(bytes: number, entries: number): void {
		this.charge(-bytes, -entries);
	}
}

export interface BoundedCacheOptions<K, V> {
	/** Row name in `boundedCacheTotals()`, e.g. `markdown.render`. */
	readonly name: string;
	readonly maxEntries: number;
	/** Byte cap of this cache, in the unit described at the top of this module. */
	readonly maxBytes: number;
	/** Entries expire this long after they were stored, checked when accessed (no timers). */
	readonly ttlMs?: number;
	/** Bytes of an entry's strings: 2 per UTF-16 code unit of the key and the value, arrays summed. */
	readonly sizeOf: (key: K, value: V) => number;
	/** Larger entries (overhead included) are refused, not stored. Defaults to `maxBytes / 8`. */
	readonly maxEntryBytes?: number;
	/**
	 * Runs once for every value that leaves the cache: capacity or shared-budget eviction, TTL expiry,
	 * `delete`, `clear`, and a `set` that replaces it with a different value or is refused.
	 */
	readonly onEvict?: (key: K, value: V) => void;
}

interface CacheEntry<V> {
	readonly value: V;
	readonly bytes: number;
	readonly expiresAt: number;
}

/**
 * Least-recently-used cache bounded by entry count and bytes, charged to the shared process budget. When
 * the shared budget is exceeded, the inserting cache evicts its own least recently used entries until the
 * new entry fits, and refuses the entry when even all of them would not make room.
 */
export class BoundedCache<K, V> {
	readonly #entries = new Map<K, CacheEntry<V>>();
	readonly #budget: CacheBudget;
	readonly #maxEntries: number;
	readonly #maxBytes: number;
	readonly #maxEntryBytes: number;
	readonly #ttlMs: number | undefined;
	readonly #sizeOf: (key: K, value: V) => number;
	readonly #onEvict: ((key: K, value: V) => void) | undefined;

	constructor(options: BoundedCacheOptions<K, V>) {
		this.#budget = new CacheBudget(options.name, options.maxBytes);
		this.#maxEntries = options.maxEntries;
		this.#maxBytes = options.maxBytes;
		this.#maxEntryBytes = Math.min(options.maxEntryBytes ?? options.maxBytes / 8, options.maxBytes);
		this.#ttlMs = options.ttlMs;
		this.#sizeOf = options.sizeOf;
		this.#onEvict = options.onEvict;
	}

	/** Entries held, counting expired ones that were not accessed since they expired. */
	get size(): number {
		return this.#entries.size;
	}

	get bytes(): number {
		return this.#budget.bytes;
	}

	/** The value, now the most recently used; `undefined` when absent or expired. */
	get(key: K): V | undefined {
		const entry = this.#live(key);
		if (entry === undefined) return undefined;
		this.#entries.delete(key);
		this.#entries.set(key, entry);
		return entry.value;
	}

	/** Whether a live entry exists; recency is unchanged. */
	has(key: K): boolean {
		return this.#live(key) !== undefined;
	}

	/** Stores the value as the most recently used; `false` when the entry is refused and not stored. */
	set(key: K, value: V): boolean {
		const previous = this.#entries.get(key);
		if (previous !== undefined) this.#detach(key, previous);
		const stored = this.#store(key, value);
		if (previous !== undefined && !(stored && previous.value === value)) this.#onEvict?.(key, previous.value);
		return stored;
	}

	delete(key: K): boolean {
		const entry = this.#entries.get(key);
		if (entry === undefined) return false;
		this.#remove(key, entry);
		return true;
	}

	clear(): void {
		for (const [key, entry] of this.#entries) this.#remove(key, entry);
	}

	#live(key: K): CacheEntry<V> | undefined {
		const entry = this.#entries.get(key);
		if (entry !== undefined && this.#ttlMs !== undefined && Date.now() >= entry.expiresAt) {
			this.#remove(key, entry);
			return undefined;
		}
		return entry;
	}

	#store(key: K, value: V): boolean {
		const bytes = this.#sizeOf(key, value) + CACHE_ENTRY_OVERHEAD_BYTES;
		// Refused without evicting anything: too large for one entry, or other caches hold so much of the
		// shared budget that giving up every entry of this one would still not make room.
		if (bytes > this.#maxEntryBytes || this.#budget.overBudget(bytes) > this.#budget.bytes) return false;
		for (const [oldest, entry] of this.#entries) {
			if (
				this.#entries.size < this.#maxEntries &&
				this.#budget.bytes + bytes <= this.#maxBytes &&
				this.#budget.overBudget(bytes) <= 0
			) {
				break;
			}
			this.#remove(oldest, entry);
		}
		const expiresAt = this.#ttlMs === undefined ? Number.POSITIVE_INFINITY : Date.now() + this.#ttlMs;
		this.#entries.set(key, { value, bytes, expiresAt });
		this.#budget.charge(bytes, 1);
		return true;
	}

	#detach(key: K, entry: CacheEntry<V>): void {
		this.#entries.delete(key);
		this.#budget.release(entry.bytes, 1);
	}

	#remove(key: K, entry: CacheEntry<V>): void {
		this.#detach(key, entry);
		this.#onEvict?.(key, entry.value);
	}
}
