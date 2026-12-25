import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { type SessionEntry, SessionManager } from "../../src/core/session-manager.ts";

const CUSTOM_TYPES = [
	"omo-opened-by",
	"omo-initial-skills",
	"omo-memory:accepted-turns",
	"senpi-memory.session-binding",
	"prompt-cache-prewarm",
	"fixture-other",
] as const;

function seeded(seed: number): () => number {
	let s = seed >>> 0;
	return () => {
		s = (s * 1664525 + 1013904223) >>> 0;
		return s / 0x100000000;
	};
}

function oracle(entries: readonly SessionEntry[], header: { readonly timestamp?: unknown } | null) {
	const customs: unknown[] = [];
	const positions = new Map<string, number>();
	let earliest: number | undefined;
	const consider = (t: unknown): void => {
		const ms = typeof t === "string" ? Date.parse(t) : typeof t === "number" ? t : Number.NaN;
		if (Number.isFinite(ms) && (earliest === undefined || ms < earliest)) earliest = ms;
	};
	consider(header?.timestamp);
	let pos = 0;
	for (const entry of entries) {
		consider(Reflect.get(entry, "timestamp"));
		if (entry.type === "custom") {
			customs.push({ id: entry.id, customType: entry.customType, data: entry.data });
			const ct: unknown = Reflect.get(entry, "customType");
			if (typeof ct === "string") positions.set(ct, pos);
		}
		pos++;
	}
	return { customs, positions, earliest };
}

function snapshot(manager: SessionManager) {
	return {
		customs: manager.getCustomHistory().map((entry) => ({
			id: entry.id,
			customType: Reflect.get(entry, "customType"),
			data: Reflect.get(entry, "data"),
		})),
		positions: new Map(CUSTOM_TYPES.map((type) => [type, manager.getCustomPosition(type)])),
		earliest: manager.getHistoryStart(),
	};
}

function randomCustom(rnd: () => number, sessionId: string, i: number): { type: string; data: unknown } {
	const type = CUSTOM_TYPES[Math.floor(rnd() * CUSTOM_TYPES.length)] ?? "fixture-other";
	switch (type) {
		case "omo-opened-by":
			return { type, data: { thread: "t" + Math.floor(rnd() * 4), device: "d" + Math.floor(rnd() * 3) } };
		case "omo-initial-skills":
			return {
				type,
				data: rnd() < 0.2 ? { names: "bad" } : { names: ["skill-a", "skill-" + Math.floor(rnd() * 3)] },
			};
		case "omo-memory:accepted-turns":
			return rnd() < 0.15
				? { type, data: { version: 1, sessionId: "other", priorUserTurns: 2, sessionBaselineTurns: 0 } }
				: { type, data: { version: 1, sessionId, priorUserTurns: i, sessionBaselineTurns: 0 } };
		case "senpi-memory.session-binding":
			return rnd() < 0.2
				? { type, data: { identity: "bad" } }
				: { type, data: { identity: "id-" + Math.floor(rnd() * 3), repoPathHash: "h" + i, boundAt: i } };
		case "prompt-cache-prewarm":
			return rnd() < 0.4
				? { type, data: { phase: "skipped", reason: "reason-" + i } }
				: { type, data: { phase: "warmed" } };
		default:
			return { type, data: rnd() < 0.3 ? undefined : { k: i, nested: { text: "x".repeat(Math.floor(rnd() * 5)) } } };
	}
}

async function play(
	manager: SessionManager,
	rnd: () => number,
	sessionId: string,
	seen: Record<string, number>,
): Promise<void> {
	const ids: string[] = [];
	const ops = 10 + Math.floor(rnd() * 14);
	for (let i = 0; i < ops; i++) {
		const r = rnd();
		if (r < 0.55) {
			const { type, data } = randomCustom(rnd, sessionId, i);
			ids.push(manager.appendCustomEntry(type, data));
			seen.append++;
		} else if (r < 0.7 && ids.length > 0) {
			const target = ids[Math.floor(rnd() * ids.length)];
			try {
				if (target !== undefined) manager.branch(target);
				seen.branch++;
			} catch {
				// A branch to an entry the mirror does not hold stays out of this history.
			}
		} else if (r < 0.78) {
			manager.resetLeaf();
			seen.reset++;
		} else if (r < 0.88) {
			const leaf = manager.getLeafId();
			const kept = leaf !== null && ids.includes(leaf) ? leaf : null;
			try {
				manager.appendCompaction("summary " + i, kept, 100 + i);
				seen.compaction++;
			} catch {
				// A compaction needs a compaction-able leaf; histories without one skip the op.
			}
		} else if (ids.length > 0) {
			const target = ids[Math.floor(rnd() * ids.length)];
			try {
				if (target !== undefined) await manager.createBranchedSession(target);
				seen.fork++;
			} catch {
				// Branching a leaf that is not on the current path is not a valid fork.
			}
		}
	}
}

describe("whole-history custom entries match the old whole-history reads", () => {
	const tempRoot = mkdtempSync(join(tmpdir(), "history-custom-facts-"));
	afterAll(() => rmSync(tempRoot, { recursive: true, force: true }));

	it("#given 500 seeded random histories #when snapshots are compared with getEntries scans #then every fact matches", async () => {
		const mismatches: unknown[] = [];
		const seen: Record<string, number> = {
			append: 0,
			branch: 0,
			reset: 0,
			compaction: 0,
			fork: 0,
			reload: 0,
			import: 0,
		};
		let checked = 0;
		for (let seed = 1; seed <= 500; seed++) {
			const rnd = seeded(seed * 2654435761 + 17);
			const fileBacked = seed % 25 === 0;
			const manager = fileBacked
				? SessionManager.create(join(tempRoot, "s" + seed), join(tempRoot, "s" + seed))
				: SessionManager.inMemory(tempRoot);
			await play(manager, rnd, manager.getSessionId(), seen);
			let subject = manager;
			if (fileBacked) {
				const file = manager.getSessionFile();
				if (file !== undefined) {
					subject = SessionManager.open(file, join(tempRoot, "s" + seed));
					seen.reload++;
				}
			}
			const entries = await subject.getEntries();
			const want = oracle(entries, subject.getHeader());
			const got = snapshot(subject);
			const positionsEqual = CUSTOM_TYPES.every(
				(type) => got.positions.get(type) === (want.positions.get(type) ?? -1),
			);
			const ok =
				JSON.stringify(got.customs) === JSON.stringify(want.customs) &&
				positionsEqual &&
				got.earliest === want.earliest;
			checked++;
			if (!ok) mismatches.push({ seed, fileBacked, got, want });
			if (seed % 50 === 0) {
				const header = subject.getHeader();
				if (header !== null) {
					const imported = SessionManager.inMemory(tempRoot, undefined, [header, ...entries]);
					const importedWant = oracle(await imported.getEntries(), imported.getHeader());
					const importedGot = snapshot(imported);
					if (
						JSON.stringify(importedGot.customs) !== JSON.stringify(importedWant.customs) ||
						importedGot.earliest !== importedWant.earliest ||
						!CUSTOM_TYPES.every(
							(type) => importedGot.positions.get(type) === (importedWant.positions.get(type) ?? -1),
						)
					) {
						mismatches.push({ seed, imported: true, importedGot, importedWant });
					}
					seen.import++;
					imported.dispose();
				}
			}
			if (fileBacked) manager.dispose();
			subject.dispose();
		}
		expect(checked).toBe(500);
		expect(mismatches).toEqual([]);
		expect(seen.append).toBeGreaterThan(500);
		expect(seen.branch).toBeGreaterThan(0);
		expect(seen.reset).toBeGreaterThan(0);
		expect(seen.compaction).toBeGreaterThan(0);
		expect(seen.fork).toBeGreaterThan(0);
		expect(seen.reload).toBeGreaterThan(0);
		expect(seen.import).toBeGreaterThan(0);
	});
});
