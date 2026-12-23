import childProcess, { type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLookupHelper } from "../src/files/lookup-helper.ts";

describe("the lookup helper", () => {
	afterEach(() => {
		vi.restoreAllMocks();
		syncBuiltinESMExports();
	});

	it("starts another process when the one it had ended between two lookups (senpi#9549)", async () => {
		const started: ChildProcess[] = [];
		const spawn = childProcess.spawn;
		vi.spyOn(childProcess, "spawn").mockImplementation(((...args: Parameters<typeof spawn>) => {
			const child = spawn(...args);
			started.push(child);
			return child;
		}) as typeof spawn);
		syncBuiltinESMExports();
		const helper = createLookupHelper();
		const release = helper.use();
		const ask = () => helper.ask("stat", tmpdir(), 0, () => false);
		await ask();

		const first = started[0];
		if (!first) throw new Error("no helper was started");
		const ended = once(first, "exit");
		first.kill("SIGKILL");
		await ended;

		await expect(ask()).resolves.toMatchObject({ directory: true });
		expect(started).toHaveLength(2);
		release();
	});
});
