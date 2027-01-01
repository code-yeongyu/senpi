import { describe, expect, it } from "vitest";
import { HistoryReductions, type HistoryReducer, type HistorySource } from "../../src/core/session-history-reduce.ts";
import type { SessionEntry } from "../../src/core/session-manager.ts";

// senpi#9978: callers of one fold share its read. A caller that aborts leaves alone: nobody else is given its abort, and
// a read that is ending because its last caller left is not joined.

const ENTRIES: readonly SessionEntry[] = Array.from({ length: 6 }, (_, index) => ({
	type: "custom",
	customType: "probe",
	id: `e${index}`,
	parentId: index === 0 ? null : `e${index - 1}`,
	timestamp: "2026-01-01T00:00:00.000Z",
}));

const countEntries: HistoryReducer<number> = { initial: () => 0, add: (count) => count + 1 };

/** A history on disk whose reads stop after their first entry until the test lets them go on. */
function gatedHistory() {
	const gates: (() => void)[] = [];
	const source: HistorySource = {
		generation: () => 1,
		count: () => ENTRIES.length,
		appendedSince: () => undefined,
		async *readAll(_count, signal) {
			const gate = new Promise<void>((resolve) => gates.push(resolve));
			for (const [index, entry] of ENTRIES.entries()) {
				if (index === 1) await gate;
				signal?.throwIfAborted();
				yield entry;
			}
		},
	};
	return {
		reductions: new HistoryReductions(source),
		reads: () => gates.length,
		release: () => gates.forEach((go) => go()),
	};
}

const folds: Readonly<Record<string, (from: HistoryReductions, signal?: AbortSignal) => Promise<number | undefined>>> =
	{
		reduce: (from, signal) => from.reduce(countEntries, signal),
		reduceBranch: (from, signal) => from.reduceBranch(countEntries, "e5", signal),
		prime: async (from, signal) => {
			await from.prime([countEntries], signal);
			return from.peek(countEntries);
		},
	};

describe.each(Object.entries(folds))("%s", (_name, fold) => {
	it("answers a caller that comes while the read of an aborted one is still ending", async () => {
		const { reductions, reads, release } = gatedHistory();
		const left = new AbortController();
		const first = fold(reductions, left.signal);
		const reason = new Error("the first caller left");
		left.abort(reason);

		const second = fold(reductions);
		release();

		await expect(first).rejects.toBe(reason);
		expect(await second).toBe(ENTRIES.length);
		expect(reads()).toBe(2);
	});

	it("goes on for the callers that stay when one of them aborts", async () => {
		const { reductions, reads, release } = gatedHistory();
		const left = new AbortController();
		const first = fold(reductions, left.signal);
		const second = fold(reductions);
		left.abort(new Error("the first caller left"));
		release();

		await expect(first).rejects.toThrow("the first caller left");
		expect(await second).toBe(ENTRIES.length);
		expect(reads()).toBe(1);
	});
});
