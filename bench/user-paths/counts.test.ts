import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	actionCounts,
	countMetrics,
	countScreenPaints,
	procCountersAvailable,
	readProcessCounters,
	snapshotTree,
	type ProcessCounters,
} from "./counts.ts";
import { ProcessTree } from "./process-tree.ts";
import { runAsRoot } from "./privileged.ts";

const FRAME_BEGIN = "\x1b[?2026h";

const countersOf = (value: number): ProcessCounters => ({
	readCalls: value,
	writeCalls: value,
	readChars: value,
	writeChars: value,
	storageReadBytes: value,
	storageWriteBytes: value,
	voluntarySwitches: value,
	involuntarySwitches: value,
});

describe("actionCounts", () => {
	test("sums the change of a running process, the whole reading of a new one, and the final reading of an ended one", () => {
		const before = new Map([
			[10, countersOf(100)],
			[11, countersOf(50)],
		]);
		const after = new Map([
			[10, countersOf(130)],
			[12, countersOf(7)],
		]);
		const ended = [
			{ pid: 11, counters: countersOf(90) },
			// 12 is still running, so the after reading already holds it and its ended entry is ignored.
			{ pid: 12, counters: { readCalls: 999 } },
		];
		const got = actionCounts(before, after, ended);
		expect(got.readCalls).toBe(30 + 7 + 40);
		expect(got.writeChars).toBe(30 + 7 + 40);
		expect(got.involuntarySwitches).toBe(30 + 7 + 40);
		expect(got.processesStarted).toBe(1);
	});

	test("counts a process that started and ended inside the action as started", () => {
		const got = actionCounts(new Map(), new Map(), [{ pid: 20, counters: countersOf(5) }]);
		expect(got.readCalls).toBe(5);
		expect(got.processesStarted).toBe(1);
	});

	test("clamps a counter that went backwards to zero", () => {
		const before = new Map([[10, countersOf(100)]]);
		const after = new Map([[10, countersOf(80)]]);
		expect(actionCounts(before, after).readCalls).toBe(0);
	});
});

describe("countScreenPaints", () => {
	test("counts the frame-start marker from the given offset", () => {
		const text = `x${FRAME_BEGIN}ab${FRAME_BEGIN}${FRAME_BEGIN}`;
		expect(countScreenPaints(text, 0)).toBe(3);
		expect(countScreenPaints(text, FRAME_BEGIN.length + 1)).toBe(2);
		expect(countScreenPaints(text, text.length)).toBe(0);
	});
});

describe("countMetrics", () => {
	test("divides each count by the actions and leaves out a terminal that is absent", () => {
		const counts = { ...countersOf(10), processesStarted: 2 };
		const metrics = countMetrics(counts, 2, { bytes: 100, paints: 4 });
		expect(metrics.readCalls).toEqual([5]);
		expect(metrics.processesStarted).toEqual([1]);
		expect(metrics.terminalBytes).toEqual([50]);
		expect(metrics.screenPaints).toEqual([2]);
		expect(Object.keys(countMetrics(counts, 1))).not.toContain("terminalBytes");
		expect(countMetrics(undefined, 1, { bytes: 3, paints: 1 })).toEqual({ terminalBytes: [3], screenPaints: [1] });
	});
});

describe("counters of a real program", () => {
	test("a live process that reads 10,000 bytes and writes 1,234 bytes plus its marker shows exactly those bytes", async () => {
		if (!procCountersAvailable()) return;
		const dir = mkdtempSync(join(tmpdir(), "counts-live-"));
		try {
			writeFileSync(join(dir, "in.bin"), Buffer.alloc(10_000, 7));
			const childFile = join(dir, "child.ts");
			writeFileSync(
				childFile,
				`
import { readFileSync, readSync, writeFileSync, writeSync } from "node:fs";

function waitLine() {
	const buffer = Buffer.alloc(64);
	let line = "";
	for (;;) {
		const read = readSync(0, buffer, 0, buffer.length, null);
		if (read <= 0) process.exit(1);
		line += buffer.toString("utf8", 0, read);
		if (line.includes("\\n")) return line;
	}
}

writeSync(1, "ready\\n");
waitLine();
writeSync(1, "armed\\n");
waitLine();
readFileSync(process.argv[2]);
writeFileSync(process.argv[3], Buffer.alloc(1234, 65));
writeSync(1, "done\\n");
waitLine();
`,
			);
			const child = Bun.spawn([process.execPath, childFile, join(dir, "in.bin"), join(dir, "out.bin")], {
				stdin: "pipe",
				stdout: "pipe",
				stderr: "pipe",
			});
			const reader = child.stdout.getReader();
			const decoder = new TextDecoder();
			let text = "";
			const readUntil = async (marker: string): Promise<void> => {
				while (!text.includes(marker)) {
					const chunk = await reader.read();
					if (chunk.done) throw new Error(`the child ended before ${marker}`);
					text += decoder.decode(chunk.value);
				}
			};
			await readUntil("ready");
			await child.stdin.write("go\n");
			await readUntil("armed");
			const before = readProcessCounters(child.pid);
			await child.stdin.write("go\n");
			await readUntil("done");
			const after = readProcessCounters(child.pid);
			const tree = new ProcessTree(child.pid, join(dir, "no-home"));
			const snapshot = snapshotTree(tree);
			expect(snapshot.has(child.pid)).toBe(true);
			await child.stdin.write("exit\n");
			await child.exited;
			expect(before).toBeDefined();
			expect(after).toBeDefined();
			if (before === undefined || after === undefined) return;
			const got = actionCounts(new Map([[child.pid, before]]), new Map([[child.pid, after]]));
			// 10,000 bytes read from the file and 3 bytes of the "go" line; 1,234 bytes written plus the 5-byte "done" marker.
			expect(got.readChars).toBe(10_003);
			expect(got.writeChars).toBe(1239);
			expect(got.readCalls).toBeGreaterThanOrEqual(2);
			expect(got.writeCalls).toBeGreaterThanOrEqual(2);
			expect(readFileSync(join(dir, "out.bin")).length).toBe(1234);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a process that ends during the action is read from its zombie and still counts its 4,000 written bytes", async () => {
		if (!procCountersAvailable()) return;
		let canUseRoot = true;
		try {
			runAsRoot("checking sudo", "true");
		} catch {
			canUseRoot = false;
		}
		if (!canUseRoot) return;
		const dir = mkdtempSync(join(tmpdir(), "counts-zombie-"));
		try {
			mkdirSync(join(dir, "home"));
			const file = join(dir, "small.bin");
			writeFileSync(file, Buffer.alloc(4000, 3));
			const child = Bun.spawn(["cat", file], {
				env: { PATH: process.env.PATH ?? "", HOME: join(dir, "home") },
				stdout: "ignore",
				stderr: "ignore",
			});
			const pause = new Int32Array(new SharedArrayBuffer(4));
			let zombie = false;
			for (let tries = 0; tries < 4000 && !zombie; tries++) {
				let stat = "";
				try {
					stat = readFileSync(`/proc/${child.pid}/stat`, "utf8");
				} catch {
					break;
				}
				if (stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0] === "Z") zombie = true;
				else Atomics.wait(pause, 0, 0, 0.25);
			}
			expect(zombie).toBe(true);
			const final = readProcessCounters(child.pid);
			await child.exited;
			expect(final).toBeDefined();
			if (final === undefined) return;
			const got = actionCounts(new Map(), new Map(), [{ pid: child.pid, counters: final }]);
			expect(got.writeChars).toBe(4000);
			expect(got.writeCalls).toBe(1);
			expect(got.readChars).toBeGreaterThanOrEqual(4000);
			expect(got.processesStarted).toBe(1);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
