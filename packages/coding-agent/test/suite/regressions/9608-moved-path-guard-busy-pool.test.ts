import childProcess, { execFileSync } from "node:child_process";
import { closeSync, openSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import movedPathGuardExtension from "../../../src/core/extensions/builtin/moved-path-guard/index.ts";
import { lookupGate } from "../../../src/core/extensions/builtin/moved-path-guard/lookup-gate.ts";
import { createCallLookups } from "../../../src/core/extensions/builtin/moved-path-guard/lookups.ts";
import type { ExtensionAPI, ToolCallEventResult } from "../../../src/core/extensions/types.ts";
import { createMovedLayout, type MovedLayout } from "../moved-path-guard-fixtures.ts";

type Handler = (event: unknown, ctx: unknown) => Promise<ToolCallEventResult | undefined>;

// senpi#9608: queue a blocking open for every file thread before the first lookup. The helper has its own pool.
async function withBusyPool<T>(home: string, check: () => Promise<T>): Promise<T> {
	// The previous lookup can outlive its check. Until it returns its slot this would test a *later* lookup.
	const gate = lookupGate();
	while (!(await gate.run(home, async () => {}))) await setImmediate();
	const fifo = join(home, "busy");
	execFileSync("mkfifo", [fifo]);
	const readers = Array.from({ length: Number(process.env.UV_THREADPOOL_SIZE) || 4 }, () => open(fifo, "r"));
	try {
		return await check();
	} finally {
		// Keep the writer open for readers still in the queue. An async open would wait behind them.
		const writer = openSync(fifo, "r+");
		try {
			await Promise.all(readers.map(async (reader) => (await reader).close()));
		} finally {
			closeSync(writer);
		}
	}
}

describe.skipIf(process.platform === "win32")("moved-path guard with a busy file pool (senpi#9608)", () => {
	let layout: MovedLayout;
	let handler: Handler;
	let releaseHelper: (() => void) | undefined;
	beforeEach(() => {
		layout = createMovedLayout();
		movedPathGuardExtension({
			registerFilesystemPolicy() {},
			on(event: string, registered: Handler) {
				if (event === "tool_call") handler = registered;
			},
		} as unknown as ExtensionAPI);
	});
	afterEach(() => {
		releaseHelper?.();
		releaseHelper = undefined;
		vi.restoreAllMocks();
		syncBuiltinESMExports();
		layout.cleanup();
	});

	// A process start on a loaded machine can take longer than the guard waits; these tests are about the busy pool.
	const startHelper = async (): Promise<void> => {
		const helper = lookupGate().helper();
		releaseHelper = helper.use();
		await helper.ask("lstat", layout.home, 0, () => false);
	};

	const call = (command: string) =>
		withBusyPool(layout.home, () => handler({ toolName: "bash", input: { command } }, { cwd: layout.home }));

	it("rejects an answer delivered after the check closed", async () => {
		const lookups = createCallLookups();
		const answer = lookups.ask("access", layout.home);
		lookups.close();
		await expect(answer).rejects.toThrow("the check is over");
	});

	it.each(["canonical", "read", "lstat", "access", "stat", "realpath"] as const)(
		"answers the first %s lookup",
		async (op) => {
			const path = join(layout.home, "file");
			writeFileSync(path, "text");
			const expected = {
				canonical: path,
				read: expect.objectContaining({ text: "text" }),
				lstat: expect.objectContaining({ file: true, size: 4 }),
				access: true,
				stat: expect.objectContaining({ file: true, size: 4 }),
				realpath: path,
			};
			await startHelper();
			const lookups = createCallLookups();
			try {
				expect(await withBusyPool(layout.home, () => lookups.ask(op, path, 4))).toEqual(expected[op]);
			} finally {
				lookups.close();
			}
		},
	);

	it("allows an ordinary command after checking it", async () => {
		await startHelper();
		await expect(call("touch ./local.txt")).resolves.toBeUndefined();
	});

	it("refuses a command by the location in the moved folder's breadcrumb", async () => {
		await startHelper();
		expect(await call(`touch ${layout.oldWorktree}/file`)).toMatchObject({
			block: true,
			reason: expect.stringContaining(join(layout.newWorktree, "file")),
		});
	});

	it.each(["cannot start", "throws ENOENT on spawn", "exits", "never replies"])(
		"refuses when the helper %s",
		async (failure) => {
			const { spawn } = childProcess;
			const started = vi.spyOn(childProcess, "spawn").mockImplementation(((
				command: string,
				args: string[],
				options: object,
			) => {
				if (failure === "throws ENOENT on spawn") throw Object.assign(new Error("spawn"), { code: "ENOENT" });
				if (failure === "cannot start") return spawn(join(layout.home, "missing"), args, options);
				return spawn(command, ["-e", failure === "exits" ? "" : "process.stdin.resume()"], options);
			}) as typeof spawn);
			syncBuiltinESMExports();

			// Only the cwd needs checking: no second lookup can be the one that starts the helper.
			expect(await call("echo ok")).toMatchObject({
				block: true,
				reason: expect.stringContaining("did not finish within 2 seconds"),
			});
			expect(started).toHaveBeenCalledTimes(1);
		},
	);
});
