import { syncBuiltinESMExports } from "node:module";
import { homedir } from "node:os";
import path, { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { currentPathPlatform } from "../../../src/core/extensions/builtin/moved-path-guard/path-match.ts";
import { createMovedPathProbe } from "../../../src/core/extensions/builtin/moved-path-guard/resolve-async.ts";
import { type FirstMissing, movedPathWalk } from "../../../src/core/extensions/builtin/moved-path-guard/walk.ts";

// senpi#9642: a long quoted argument that starts with "/" is one path to the guard. The names below its first missing
// folder must not each cost a path as long as the text before them.
describe.skipIf(process.platform === "win32")("the moved-path guard on a text longer than a path", () => {
	it("builds as many paths for 4000 names as for 1000", async () => {
		const joined = vi.spyOn(path, "join");
		syncBuiltinESMExports();
		const pathsBuilt = async (names: number): Promise<number> => {
			const probe = createMovedPathProbe();
			joined.mockClear();
			expect(await probe.resolve(`/senpi-no-such-folder${"/name".repeat(names)}`, true)).toBeUndefined();
			probe.close();
			return joined.mock.calls.length;
		};
		try {
			await pathsBuilt(1000);

			expect(await pathsBuilt(4000)).toBe(await pathsBuilt(1000));
		} finally {
			joined.mockRestore();
			syncBuiltinESMExports();
		}
	});

	it("still stops at the home's parent when that lies below the missing folder", () => {
		const stop = dirname(homedir());
		const asked = (firstMissing: FirstMissing): string[] => {
			const files: string[] = [];
			const walk = movedPathWalk(join(stop, "other", "file.txt"), currentPathPlatform(), firstMissing);
			for (let step = walk.next(); !step.done; step = walk.next(undefined)) {
				if (step.value.op === "json") files.push(step.value.file);
			}
			return files;
		};

		expect(asked(() => stop)).toEqual(asked(() => undefined));
	});
});
