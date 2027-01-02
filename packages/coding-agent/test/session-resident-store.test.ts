import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { RESIDENT_STRING_PREFIX, ResidentStringStore } from "../src/core/session-resident-store.ts";
import { measureResidentStringMetrics, weightedChars } from "../src/core/string-token-weight.ts";

const KB = 1024;

function tempDir(prefix: string): string {
	return mkdtempSync(join(tmpdir(), prefix));
}

describe("resident string metrics", () => {
	const texts = [
		"",
		"a",
		"A9+/=_-".repeat(72),
		"x".repeat(510),
		"x".repeat(511),
		"x".repeat(600),
		'q"'.repeat(400),
		"한글".repeat(400),
	];
	it.each(texts)("measure the JSON form of a string without building it (%#)", (text) => {
		const json = JSON.stringify(text);
		expect(measureResidentStringMetrics(text)).toEqual({
			length: text.length,
			weighted: weightedChars(text),
			jsonLength: json.length,
			jsonWeighted: weightedChars(json),
		});
	});
});

describe("ResidentStringStore", () => {
	it("releases and hydrates deep tool history three times without mutating the caller (#8747)", async () => {
		const dir = tempDir("resident-store-depth-");
		try {
			const store = new ResidentStringStore({ blobsDir: () => join(dir, "blobs") });
			const first = "a".repeat(40 * KB);
			const last = "b".repeat(40 * KB);
			const shared = Object.freeze({ label: "unchanged" });
			const leaf = Object.freeze({ first, shared, last });
			let details: unknown = leaf;
			const depth = 65_536;
			for (let i = 0; i < depth; i++) details = Object.freeze([i, details]);
			const original = Object.freeze({ role: "toolResult", details, alias: details });
			function inspect(value: unknown) {
				for (let i = depth - 1; i >= 0; i--) {
					if (!Array.isArray(value) || value.length !== 2 || value[0] !== i) throw new Error(`Bad level ${i}`);
					value = value[1];
				}
				return value as typeof leaf;
			}
			let history = original;
			for (let cycle = 0; cycle < 3; cycle++) {
				const ids = new Set<string>();
				const copy = store.externalizeCopy(history, 32 * KB, ids);
				expect(copy.details !== history.details).toBe(true);
				expect(copy.alias === copy.details).toBe(true);
				const stored = inspect(copy.details);
				expect(stored.shared).toBe(shared);
				expect(ids.size).toBe(2);
				expect([stored.first, stored.last]).toEqual([...ids].map((id) => RESIDENT_STRING_PREFIX + id));
				expect(inspect(history.details)).toEqual(leaf);
				await store.spillResidentAsync(ids);
				expect(store.size().entries).toBe(0);
				store.materializeInPlace([copy]);
				expect(inspect(copy.details)).toEqual(leaf);
				expect(inspect(original.details)).toBe(leaf);
				history = copy;
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("hydrates a deep token independently of the copy walk and preserves cycles (#8747)", () => {
		const store = new ResidentStringStore();
		const text = "z".repeat(40 * KB);
		const leaf = { text: store.externalize(text) };
		expect(leaf.text).not.toBe(text);
		let root: unknown = leaf;
		for (let i = 0; i < 65_536; i++) root = { child: root };
		const cycle: unknown[] = [];
		cycle.push(cycle, root);
		store.materializeInPlace([cycle]);
		expect(cycle[0] === cycle).toBe(true);
		expect(leaf.text).toBe(text);
	});

	it("shares untouched branches and keeps back edges on the original during copy (#8747)", () => {
		const store = new ResidentStringStore();
		const text = "x".repeat(40 * KB);
		const untouched = Object.freeze({ label: "unchanged" });
		const cycle: unknown[] = [untouched, text];
		cycle.push(cycle);
		Object.freeze(cycle);
		const copy = store.externalizeCopy(cycle);
		expect(copy !== cycle).toBe(true);
		expect(copy[0]).toBe(untouched);
		expect(copy[1]).not.toBe(text);
		expect(copy[2] === cycle).toBe(true);
		expect(cycle[1]).toBe(text);
		expect(store.externalizeCopy(untouched)).toBe(untouched);
	});

	it("round-trips large strings without a backing directory", () => {
		const store = new ResidentStringStore({ maxBytes: Number.MAX_SAFE_INTEGER });
		const text = "a".repeat(40 * KB);
		const token = store.externalize(text);
		expect(token).not.toBe(text);
		expect(store.materialize(token)).toBe(text);
	});

	it("budgets strings by their representation, two bytes per unit once one unit is above U+00FF", () => {
		const dir = tempDir("resident-store-representation-");
		const blobs = join(dir, "blobs");
		try {
			// Mostly ASCII with one arrow: a 16-bit string, twice its length in bytes, about its length as UTF-8.
			const wide = `${"a".repeat(40 * KB)}\u2192`;
			// Every unit at most U+00FF: an 8-bit string, one byte per unit, twice that as UTF-8.
			const latin1 = "\u00e9".repeat(40 * KB);
			const measured = new ResidentStringStore({ maxBytes: Number.MAX_SAFE_INTEGER });
			measured.externalize(wide);
			measured.externalize(latin1);
			expect(measured.size()).toEqual({
				entries: 2,
				approxBytes: (40 * KB + 1) * 2 + 40 * KB,
				utf8Bytes: 40 * KB + 3 + 40 * KB * 2,
			});

			// Its UTF-8 length fits a 64 KiB budget; its representation does not, so it goes to its blob.
			const bounded = new ResidentStringStore({ maxBytes: 64 * KB, blobsDir: () => blobs });
			const token = bounded.externalize(wide);
			expect(bounded.stats().evictedCount).toBe(1);
			expect(bounded.materialize(token)).toBe(wide);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("never evicts without a recoverable backing directory", () => {
		const store = new ResidentStringStore({ maxBytes: 64 * KB });
		const first = store.externalize("x".repeat(40 * KB));
		const second = store.externalize("y".repeat(40 * KB));

		expect(store.materialize(first)).toBe("x".repeat(40 * KB));
		expect(store.materialize(second)).toBe("y".repeat(40 * KB));
		expect(store.stats().evictedCount).toBe(0);
	});

	it("evicts to disk over budget and hydrates transparently", () => {
		const dir = tempDir("resident-store-evict-");
		const blobs = join(dir, "blobs");
		try {
			const store = new ResidentStringStore({ maxBytes: 96 * KB, blobsDir: () => blobs });
			const texts = ["a".repeat(40 * KB), "b".repeat(40 * KB), "c".repeat(40 * KB)];
			const tokens = texts.map((text) => store.externalize(text));

			const stats = store.stats();
			expect(stats.evictedCount ?? 0).toBeGreaterThan(0);
			expect(stats.blobBytes).toBeLessThanOrEqual(96 * KB);
			expect(readdirSync(blobs).some((file) => file.endsWith(".blob"))).toBe(true);

			for (const [index, token] of tokens.entries()) {
				expect(store.materialize(token)).toBe(texts[index]);
			}
			expect(store.stats().blobBytes).toBeLessThanOrEqual(96 * KB);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("keeps recently used strings resident and evicts the oldest first", () => {
		const dir = tempDir("resident-store-lru-");
		const blobs = join(dir, "blobs");
		try {
			const store = new ResidentStringStore({ maxBytes: 80 * KB, blobsDir: () => blobs });
			const oldText = "o".repeat(40 * KB);
			const oldToken = store.externalize(oldText);
			const newText = "n".repeat(40 * KB);
			store.externalize(newText);

			expect(store.materialize(oldToken)).toBe(oldText);

			store.externalize("t".repeat(40 * KB));
			expect(store.materialize(oldToken)).toBe(oldText);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("evict, hydrate and re-externalize adds no blob file", () => {
		const dir = tempDir("resident-store-rehydrate-");
		const blobs = join(dir, "blobs");
		try {
			const store = new ResidentStringStore({ maxBytes: KB, blobsDir: () => blobs });
			const text = "h".repeat(40 * KB);
			const token = store.externalize(text);
			const blobFilesAfterEviction = readdirSync(blobs).length;
			const evictionsAfterFirst = store.stats().evictedCount ?? 0;

			const reToken = store.externalize(store.materialize(token));

			expect(reToken).toBe(token);
			expect(readdirSync(blobs)).toHaveLength(blobFilesAfterEviction);
			// The hydrated string re-enters the resident map and is evicted onto its own
			// existing blob; a stale reverse index would skip both.
			expect(store.stats().evictedCount).toBe(evictionsAfterFirst + 1);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("stores sharing one backing directory never hydrate each other's text", () => {
		const dir = tempDir("resident-store-shared-");
		const blobs = join(dir, "blobs");
		try {
			const storeA = new ResidentStringStore({ maxBytes: KB, blobsDir: () => blobs });
			const storeB = new ResidentStringStore({ maxBytes: KB, blobsDir: () => blobs });
			const textA = "a".repeat(40 * KB);
			const textB = "b".repeat(40 * KB);

			const tokenA = storeA.externalize(textA);
			const tokenB = storeB.externalize(textB);

			expect(storeA.materialize(tokenA)).toBe(textA);
			expect(storeB.materialize(tokenB)).toBe(textB);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("keeps strings resident when the backing directory is unwritable", () => {
		const dir = tempDir("resident-store-fail-");
		try {
			const blocker = join(dir, "blocker");
			writeFileSync(blocker, "not a directory", "utf8");
			const store = new ResidentStringStore({ maxBytes: KB, blobsDir: () => join(blocker, "blobs") });

			const text = "f".repeat(40 * KB);
			const token = store.externalize(text);
			expect(store.materialize(token)).toBe(text);
			expect(store.stats().evictedCount).toBe(0);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("writes every blob as the JSON envelope, byte for byte, and reads each text back", async () => {
		const dir = tempDir("resident-store-envelope-");
		const blobs = join(dir, "blobs");
		try {
			const texts = [
				"iVBORw0KGgo+/=_-".repeat(3 * KB),
				'{"v":1,"text":"quoted \\ \n 한글"}'.repeat(2 * KB),
				`${"A".repeat(40 * KB)}"}`,
			];
			for (const spill of ["sync", "async"] as const) {
				const store = new ResidentStringStore({ maxBytes: 512 * KB, blobsDir: () => join(blobs, spill) });
				const tokens = texts.map((text) => store.externalize(text));
				const ids = tokens.map((token) => token.slice(RESIDENT_STRING_PREFIX.length));
				if (spill === "sync") store.spillResident();
				else await store.spillResidentAsync(new Set(ids));

				for (const [index, id] of ids.entries()) {
					const written = readFileSync(join(blobs, spill, `${id}.blob`), "utf8");
					expect(written === JSON.stringify({ v: 1, text: texts[index] }), `${spill} blob ${index}`).toBe(true);
					expect(store.materialize(tokens[index]) === texts[index], `${spill} text ${index}`).toBe(true);
				}
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("spills resident strings to the backing and keeps the backing for hydration", () => {
		const dir = tempDir("resident-store-spill-");
		const blobs = join(dir, "blobs");
		try {
			const store = new ResidentStringStore({ maxBytes: 96 * KB, blobsDir: () => blobs });
			const texts = ["a".repeat(40 * KB), "b".repeat(40 * KB)];
			const tokens = texts.map((text) => store.externalize(text));

			store.spillResident();

			expect(store.stats().blobCount).toBe(0);
			expect(store.stats().blobBytes).toBe(0);
			expect(readdirSync(blobs).filter((file) => file.endsWith(".blob"))).toHaveLength(2);
			for (const [index, token] of tokens.entries()) {
				expect(store.materialize(token)).toBe(texts[index]);
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("hydrates readable-but-corrupt blobs by falling back to JSONL recovery", () => {
		const dir = tempDir("resident-store-corrupt-");
		const blobs = join(dir, "blobs");
		try {
			const store = new ResidentStringStore({ maxBytes: KB, blobsDir: () => blobs });
			const text = "c".repeat(40 * KB);
			const token = store.externalize(text);

			writeFileSync(join(blobs, `${token.slice(RESIDENT_STRING_PREFIX.length)}.blob`), "{corrupt", "utf8");

			const fallback = new Map([[token.slice(RESIDENT_STRING_PREFIX.length), text]]);
			expect(store.materialize(token, (id) => fallback.get(id))).toBe(text);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("re-externalizing a spilled string makes it resident again with the same token", () => {
		const dir = tempDir("resident-store-respill-");
		const blobs = join(dir, "blobs");
		try {
			const store = new ResidentStringStore({ maxBytes: 96 * KB, blobsDir: () => blobs });
			const text = "a".repeat(40 * KB);
			const token = store.externalize(text);
			store.spillResident();
			expect(store.stats().blobCount).toBe(0);

			const reToken = store.externalize(text);

			expect(reToken).toBe(token);
			expect(store.stats().blobCount).toBe(1);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("a corrupt blob is removed on read so the next eviction rewrites it", () => {
		const dir = tempDir("resident-store-corrupt-prune-");
		const blobs = join(dir, "blobs");
		try {
			const store = new ResidentStringStore({ maxBytes: KB, blobsDir: () => blobs });
			const text = "c".repeat(40 * KB);
			const token = store.externalize(text);
			const id = token.slice(RESIDENT_STRING_PREFIX.length);
			const blobFile = join(blobs, `${id}.blob`);
			expect(existsSync(blobFile)).toBe(true);
			writeFileSync(blobFile, "{corrupt", "utf8");

			const hydrated = store.materialize(token, (missing) => (missing === id ? text : undefined));

			expect(hydrated).toBe(text);
			expect(existsSync(blobFile)).toBe(false);
			expect(store.externalize(text)).toBe(token);
			expect(existsSync(blobFile)).toBe(true);
			expect(store.materialize(token)).toBe(text);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("leaves strings resident on spill without a backing directory", () => {
		const store = new ResidentStringStore({ maxBytes: 64 * KB });
		const text = "x".repeat(40 * KB);
		const token = store.externalize(text);

		store.spillResident();

		expect(store.materialize(token)).toBe(text);
	});

	it("externalizeCopy/materializeInPlace round-trips runtime state and never writes into the original", () => {
		const dir = tempDir("resident-store-inplace-");
		try {
			const store = new ResidentStringStore({ maxBytes: 64 * KB, blobsDir: () => join(dir, "blobs") });
			const large = "m".repeat(40 * KB);
			const state = { messages: [{ role: "user", content: [{ type: "text", text: large }] }] };

			const tokenized = store.externalizeCopy(state);
			expect(JSON.stringify(tokenized)).toContain(RESIDENT_STRING_PREFIX.slice(1, 20));
			expect(state.messages[0].content[0].text).toBe(large);

			store.materializeInPlace([tokenized]);
			expect(tokenized.messages[0]?.content[0]?.text).toBe(large);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("spills only the strings an idle release tokenized, each once its blob is written", async () => {
		const dir = tempDir("resident-store-release-spill-");
		const blobs = join(dir, "blobs");
		try {
			const store = new ResidentStringStore({ maxBytes: Number.MAX_SAFE_INTEGER, blobsDir: () => blobs });
			const kept = "k".repeat(40 * KB);
			store.externalize(kept);
			const released = "r".repeat(8 * KB);
			const tokenIds = new Set<string>();
			const tokenized = store.externalizeCopy({ text: released }, 4 * KB, tokenIds);
			expect(tokenIds.size).toBe(1);

			await store.spillResidentAsync(tokenIds);

			// The released string went to its blob; the string it never tokenized stays resident.
			expect(store.size().entries).toBe(1);
			expect(readdirSync(blobs).filter((file) => file.endsWith(".blob"))).toHaveLength(1);
			store.materializeInPlace([tokenized]);
			expect(tokenized.text).toBe(released);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("removes blob files on clear", () => {
		const dir = tempDir("resident-store-clear-");
		const blobs = join(dir, "blobs");
		try {
			const store = new ResidentStringStore({ maxBytes: 64 * KB, blobsDir: () => blobs });
			store.externalize("x".repeat(40 * KB));
			store.externalize("y".repeat(40 * KB));
			expect(existsSync(blobs)).toBe(true);

			store.clear();
			expect(existsSync(blobs)).toBe(false);
			expect(store.stats()).toMatchObject({ blobCount: 0, blobBytes: 0, evictedCount: 0, evictedBytes: 0 });
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("BigInt values throw the JSON TypeError", () => {
		const store = new ResidentStringStore({ maxBytes: Number.MAX_SAFE_INTEGER });

		expect(() => store.externalize({ n: 1n })).toThrow(/BigInt/);
	});

	it("round-trips surrogate pairs through eviction", () => {
		const dir = tempDir("resident-store-utf16-");
		const blobs = join(dir, "blobs");
		try {
			const store = new ResidentStringStore({ maxBytes: 100 * KB, blobsDir: () => blobs });
			const text = "🦊".repeat(33_000);
			const token = store.externalize(text);
			store.externalize("z".repeat(33_000));
			expect(store.materialize(token)).toBe(text);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("SessionManager resident store wiring", () => {
	it("rebuilds materialized views after dropMaterializedCaches", async () => {
		const { SessionManager } = await import("../src/core/session-manager.ts");
		const dir = tempDir("resident-sm-drop-");
		try {
			const sessionDir = join(dir, "sessions");
			mkdirSync(sessionDir, { recursive: true });
			const session = SessionManager.create(dir, sessionDir);
			session.appendMessage({ role: "user", content: [{ type: "text", text: "hello" }], timestamp: Date.now() });

			const before = await session.getEntries();
			expect(before).toHaveLength(1);

			session.dropMaterializedCaches();

			const after = await session.getEntries();
			expect(after).toHaveLength(1);
			expect(after[0]!.id).toBe(before[0]!.id);
			expect(session.getResidentStoreStats().blobCount).toBe(0);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
