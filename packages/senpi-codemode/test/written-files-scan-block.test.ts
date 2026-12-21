import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { cellMayWrite } from "../src/written-files/cell-may-write.ts";
import type { FileSignature, FsAccess } from "../src/written-files/scan-boundaries.ts";
import { createScanDeadline } from "../src/written-files/scan-budget.ts";
import { workspaceFs } from "../src/written-files/workspace-fs.ts";
import { WorkspaceScanner } from "../src/written-files/workspace-scan.ts";
import { WrittenFiles } from "../src/written-files/written-files.ts";
import { writtenFilesHarness } from "./eval/written-files-fakes.ts";

function createVirtualClock(initialMs = 10_000) {
	let currentMs = initialMs;
	let nextId = 1;
	const timers = new Map<number, { readonly atMs: number; readonly fire: () => void }>();
	return {
		now: () => currentMs,
		scheduleTimeout: (ms: number, onTimeout: () => void) => {
			const id = nextId++;
			timers.set(id, { atMs: currentMs + Math.max(0, ms), fire: onTimeout });
			return () => {
				timers.delete(id);
			};
		},
		advance(deltaMs: number): void {
			currentMs += deltaMs;
			for (const [id, entry] of [...timers]) {
				if (entry.atMs <= currentMs) {
					timers.delete(id);
					entry.fire();
				}
			}
		},
	};
}

// oh-my-openagent#17583: detached/follow-up eval cells must not block for minutes behind written-files scanning.
describe("written-files scan bounding (oh-my-openagent#17583)", () => {
	it("bounds slow settlement sniffing under the shared scan budget so a follow-up cell's ready does not stall", async () => {
		const clock = createVirtualClock();
		const harness = writtenFilesHarness();
		const sniffHold = Promise.withResolvers<void>();
		let holdingSniff = false;
		const baseRead = harness.workspace.fs.read;
		const fs: FsAccess = {
			...harness.workspace.fs,
			read: async (path, limit, accept) => {
				if (holdingSniff && path.endsWith("slow.ts")) await sniffHold.promise;
				return await baseRead(path, limit, accept);
			},
		};
		const writtenFiles = new WrittenFiles({
			cwd: harness.workspace.cwd,
			artifactsDir: harness.workspace.absolute("artifacts"),
			git: harness.workspace.git,
			fs,
			timeoutMs: 500,
			now: clock.now,
			scheduleTimeout: clock.scheduleTimeout,
		});

		const first = writtenFiles.open(harness.ctx);
		await first.ready;
		harness.workspace.write("src/slow.ts", "export const slow = 1;\n");
		holdingSniff = true;
		const settling = first.settle(new AbortController().signal);

		const followUp = writtenFiles.open(harness.ctx);
		let followUpReady = false;
		void followUp.ready.then(() => {
			followUpReady = true;
		});

		for (let i = 0; i < 10; i++) await Promise.resolve();
		expect(followUpReady).toBe(false);

		clock.advance(500);
		const firstOutcome = await settling;
		await followUp.ready;
		sniffHold.resolve();
		first.close();
		followUp.close();

		expect(firstOutcome).toEqual({ kind: "unchecked", reason: "over_budget", disabled: false });
		expect(followUpReady).toBe(true);
	});

	it("skips workspace scanning for trivial Python f-string print cells while still catching unsafe f-string calls", () => {
		expect(cellMayWrite("py", 'print(f"count: {n}")', false)).toBe(false);
		expect(cellMayWrite("py", 'print(f"{name}: {len(items):.2f}")', false)).toBe(false);
		expect(cellMayWrite("py", 'print(f"literal {{braces}} {x!r}")', false)).toBe(false);
		expect(cellMayWrite("py", 'f"{1:\'<10}"', false)).toBe(false);
		expect(cellMayWrite("py", "f\"{open('a.txt', 'w').write('x')}\"", false)).toBe(true);
		expect(cellMayWrite("py", "f\"{1:'<10}{open(p, 'w').write('A')}{2:'<10}\"", false)).toBe(true);
		expect(cellMayWrite("py", "f\"{x:'{open(p, 'w').write('A')}'}\"", false)).toBe(true);
		expect(cellMayWrite("py", 'rf\'\\{open("a.txt", "w").write("x")}\'', false)).toBe(true);
		expect(cellMayWrite("py", 'rf"\\{open(p, "w").write("x")}"', false)).toBe(true);
		expect(cellMayWrite("py", 'print(f"{unknown_helper(1)}")', false)).toBe(true);
		expect(cellMayWrite("py", 'print(f"{obj.save()}")', false)).toBe(true);
	});

	it("attaches a rejection handler when ScanDeadline.race is called after expiry", async () => {
		const clock = createVirtualClock(10_000);
		const deadline = createScanDeadline(100, clock.now, clock.scheduleTimeout);
		clock.advance(200);
		const deferred = Promise.withResolvers<string>();
		let unhandled = false;
		const onUnhandled = () => {
			unhandled = true;
		};
		process.on("unhandledRejection", onUnhandled);
		try {
			const outcome = await deadline.race(deferred.promise);
			expect(outcome).toEqual({ kind: "timeout" });
			deferred.reject(new Error("late failure"));
			await new Promise<void>((resolve) => setImmediate(resolve));
			expect(unhandled).toBe(false);
		} finally {
			process.off("unhandledRejection", onUnhandled);
		}
	});

	it("deduplicates realpath lookups across a single workspace scan pass", async () => {
		const cwd = join("/", "repo");
		const artifactsDir = join("/", "artifacts");
		const sig: FileSignature = { size: 16, mtimeMs: 1, ctimeMs: 1, ino: 1, dev: 1 };
		const realpathCalls: string[] = [];
		const access: FsAccess = {
			realpath: async (path) => {
				realpathCalls.push(path);
				return path;
			},
			lstat: async () => sig,
			identity: async () => ({ kind: "absent" }),
			read: async () => undefined,
		};
		const fs = workspaceFs({ cwd, artifactsDir }, access);
		const entries = Array.from({ length: 20 }, (_, i) => `? src/file-${i}.ts`);
		const scanner = new WorkspaceScanner({
			cwd,
			artifactsDir,
			fs,
			git: async (args) =>
				args[0] === "rev-parse"
					? { kind: "ok", stdout: `${cwd}\n\n` }
					: { kind: "ok", stdout: `# branch.oid 1111\0${entries.join("\0")}\0` },
		});

		const scan = await scanner.scan();

		expect(scan.kind).toBe("files");
		if (scan.kind === "files") expect(scan.files.size).toBe(20);
		expect(realpathCalls).toHaveLength(3);
	});
});
