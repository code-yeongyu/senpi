import assert from "node:assert";
import { describe, it } from "node:test";
import { BoundedCache, boundedCacheTotals, CACHE_ENTRY_OVERHEAD_BYTES } from "../src/bounded-cache.ts";

// Guards the public `BoundedCache` API (exported from the package barrel) and the process-global totals the
// memory report reads structurally. Node runs each test file in its own process and nothing above creates a
// cache, so the shared budget read from the environment when the first cache is created is this 1 MiB.
process.env.SENPI_TUI_CACHE_BUDGET_MB = "1";
const MIB = 1024 * 1024;

function sizedCache(name: string, options: { maxEntries?: number; maxBytes?: number; maxEntryBytes?: number }) {
	return new BoundedCache<string, number>({
		name,
		maxEntries: options.maxEntries ?? 100,
		maxBytes: options.maxBytes ?? 8000,
		maxEntryBytes: options.maxEntryBytes,
		sizeOf: (_key, size) => size,
	});
}

function heldKeys(cache: BoundedCache<string, number>, keys: readonly string[]): string[] {
	return keys.filter((key) => cache.has(key));
}

describe("BoundedCache", () => {
	it("evicts least recently used entries first once the byte cap is reached", () => {
		// given: three entries fill the 500-byte cap; reading "a" leaves "b" least recently used
		const cache = sizedCache("test.lru", { maxBytes: 500, maxEntryBytes: 500 });
		cache.set("a", 100);
		cache.set("b", 100);
		cache.set("c", 100);
		cache.get("a");

		// when
		cache.set("d", 100);
		const afterOne = heldKeys(cache, ["a", "b", "c", "d"]);
		cache.set("e", 250);
		const afterLarger = heldKeys(cache, ["a", "b", "c", "d", "e"]);

		// then
		assert.deepStrictEqual(afterOne, ["a", "c", "d"]);
		assert.deepStrictEqual(afterLarger, ["d", "e"]);
		assert.strictEqual(cache.bytes, 100 + 250 + 2 * CACHE_ENTRY_OVERHEAD_BYTES);
		cache.clear();
	});

	it("refuses an entry larger than maxEntryBytes without evicting what it holds", () => {
		// given: the default maxEntryBytes is an eighth of the 8000-byte cap
		const cache = sizedCache("test.oversize", {});
		cache.set("small", 100);
		const bytesBefore = cache.bytes;

		// when
		const stored = cache.set("large", 1000);

		// then
		assert.strictEqual(stored, false);
		assert.deepStrictEqual(heldKeys(cache, ["small", "large"]), ["small"]);
		assert.strictEqual(cache.bytes, bytesBefore);
		cache.clear();
	});

	it("expires an entry ttlMs after it was stored, removing it only when it is next accessed", (t) => {
		// given
		t.mock.timers.enable({ apis: ["Date"], now: 0 });
		const evicted: string[] = [];
		const cache = new BoundedCache<string, number>({
			name: "test.ttl",
			maxEntries: 10,
			maxBytes: 8000,
			ttlMs: 1000,
			sizeOf: (_key, size) => size,
			onEvict: (key) => evicted.push(key),
		});
		cache.set("a", 10);

		// when
		t.mock.timers.tick(999);
		const beforeExpiry = cache.get("a");
		t.mock.timers.tick(1);
		const heldUntilAccessed = { size: cache.size, evicted: [...evicted] };
		const afterExpiry = cache.get("a");

		// then
		assert.strictEqual(beforeExpiry, 10);
		assert.deepStrictEqual(heldUntilAccessed, { size: 1, evicted: [] });
		assert.strictEqual(afterExpiry, undefined);
		assert.deepStrictEqual({ size: cache.size, bytes: cache.bytes, evicted }, { size: 0, bytes: 0, evicted: ["a"] });
	});

	it("reports every removal to onEvict: capacity, replacement, refused replacement, delete, TTL and clear", (t) => {
		// given
		t.mock.timers.enable({ apis: ["Date"], now: 0 });
		const evicted: Array<[string, number]> = [];
		const cache = new BoundedCache<string, number>({
			name: "test.on-evict",
			maxEntries: 2,
			maxBytes: 8000,
			ttlMs: 1000,
			sizeOf: (_key, size) => size,
			onEvict: (key, value) => evicted.push([key, value]),
		});

		// when
		cache.set("a", 1);
		cache.set("b", 2);
		cache.set("c", 3); // capacity path for "a"
		cache.set("c", 4); // replacement path for 3
		cache.set("c", 4); // the same value again is no removal
		cache.set("c", 5000); // refused-replacement path for 4, so it is never served stale
		cache.delete("b");
		cache.set("d", 5);
		t.mock.timers.tick(1000);
		cache.get("d"); // TTL path
		cache.set("e", 6);
		cache.set("f", 7);
		cache.clear();

		// then
		assert.deepStrictEqual(evicted, [
			["a", 1],
			["c", 3],
			["c", 4],
			["b", 2],
			["d", 5],
			["e", 6],
			["f", 7],
		]);
		assert.deepStrictEqual({ size: cache.size, bytes: cache.bytes }, { size: 0, bytes: 0 });
	});

	it("charges one process budget: an inserting cache evicts only its own entries and refuses what cannot fit", () => {
		// given: `first` holds most of the 1 MiB budget; each cache's own cap would allow far more
		const first = sizedCache("test.shared-first", { maxBytes: MIB, maxEntryBytes: MIB });
		const second = sizedCache("test.shared-second", { maxBytes: MIB, maxEntryBytes: MIB });
		first.set("held", 600_000);
		second.set("older", 300_000);

		// when
		const storedNewer = second.set("newer", 300_000);
		const afterNewer = { first: heldKeys(first, ["held"]), second: heldKeys(second, ["older", "newer"]) };
		const storedTooLarge = second.set("too-large", 500_000);

		// then: "newer" fits once `second` gives up its own older entry; "too-large" would not fit even if
		// `second` gave up everything, so nothing is evicted for it
		assert.strictEqual(storedNewer, true);
		assert.deepStrictEqual(afterNewer, { first: ["held"], second: ["newer"] });
		assert.strictEqual(storedTooLarge, false);
		assert.deepStrictEqual(heldKeys(second, ["newer", "too-large"]), ["newer"]);
		assert.deepStrictEqual(
			boundedCacheTotals().filter((row) => row.name.startsWith("test.shared-")),
			[
				{ name: "test.shared-first", entries: 1, bytes: 600_000 + CACHE_ENTRY_OVERHEAD_BYTES, maxBytes: MIB },
				{ name: "test.shared-second", entries: 1, bytes: 300_000 + CACHE_ENTRY_OVERHEAD_BYTES, maxBytes: MIB },
			],
		);

		// and: the memory report reads the same figures structurally from the process-global key
		const published: unknown = Reflect.get(globalThis, Symbol.for("senpi.tui.cache-totals"));
		assert.ok(typeof published === "object" && published !== null);
		assert.deepStrictEqual(
			{
				bytes: Reflect.get(published, "bytes"),
				budgetBytes: Reflect.get(published, "budgetBytes"),
				caches: Reflect.get(published, "caches"),
			},
			{
				bytes: boundedCacheTotals().reduce((sum, row) => sum + row.bytes, 0),
				budgetBytes: MIB,
				caches: boundedCacheTotals(),
			},
		);
		first.clear();
		second.clear();
	});
});
