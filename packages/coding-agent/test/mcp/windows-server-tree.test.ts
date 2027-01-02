import type { WindowsProcessRow } from "@earendil-works/pi-agent-core/node";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	beginWindowsLookup,
	type ProcessTreeDeps,
	reapProcessTree,
	type WindowsLookup,
} from "../../src/core/extensions/builtin/mcp/process-tree.ts";
import {
	takeWindowsServer,
	trackWindowsServer,
	type WindowsJobHost,
} from "../../src/core/extensions/builtin/mcp/windows-server-job.ts";
import type { Kernel32Job } from "../../src/modes/rpc/tool-child/windows-job.ts";

// senpi#10269: `cmd /c npx <server>` leaves the server when only `cmd` ends, and a dead `cmd` leads to nothing.

// Above any real pid: a row with the pid of this test run would count as its own ancestor.
const ROOT = 100_005_000;
const NOW = Date.UTC(2027, 0, 2);
const at = (ms: number): bigint => BigInt(NOW + ms) * 10_000n + 116_444_736_000_000_000n;
const row = (pid: number, parentPid: number, startedMs: number, name = "node.exe"): WindowsProcessRow => ({
	pid,
	parentPid,
	createdAt: at(startedMs),
	name,
});
const silent = { error: () => {} };
afterEach(() => {
	vi.useRealTimers();
	takeWindowsServer(ROOT);
});

/** A host whose `taskkill` ends the pids it is given. */
function host(rows: readonly WindowsProcessRow[], taskkill: "works" | "fails" = "works") {
	const alive = new Set(rows.map((entry) => entry.pid));
	const errors: string[] = [];
	const deps: { -readonly [Key in keyof ProcessTreeDeps]: ProcessTreeDeps[Key] } = {
		platform: "win32",
		execFile: async (_file, args) => {
			if (taskkill === "fails") throw Object.assign(new Error("Access is denied"), { code: 1 });
			for (const arg of args) alive.delete(Number(arg));
			return { stdout: "" };
		},
		kill: () => {},
		isAlive: (pid) => alive.has(pid),
		listWindowsProcesses: async () => rows,
	};
	const stop = (lookup?: WindowsLookup) =>
		reapProcessTree(
			ROOT,
			{ termWaitMs: 0, killWaitMs: 0, lookup, logger: { error: (message) => errors.push(message) } },
			deps,
		);
	return { alive, deps, errors, stop };
}

describe("stopping an MCP server without a Windows job", () => {
	it("ends what a root that is already gone had started", async () => {
		const target = host([row(100_006_000, ROOT, 100), row(100_007_000, 100_006_000, 200), row(100_008_000, 1, 50)]);
		trackWindowsServer(ROOT, silent, { now: () => NOW });

		await target.stop();

		expect([...target.alive]).toEqual([100_008_000]);
	});

	it("leaves a foreign process that got the root's pid since, and its children", async () => {
		const target = host([row(ROOT, 1, 9000), row(100_006_000, ROOT, 100), row(100_009_100, ROOT, 9500)]);
		trackWindowsServer(ROOT, silent, { now: () => NOW });

		await target.stop();

		expect([...target.alive]).toEqual([ROOT, 100_009_100]);
	});

	it("leaves an old process whose own dead parent had the root's pid", async () => {
		const target = host([row(ROOT, 1, -1), row(100_006_000, ROOT, 100), row(100_004_000, ROOT, -90_000)]);
		trackWindowsServer(ROOT, silent, { now: () => NOW });

		await target.stop();

		expect([...target.alive]).toEqual([100_004_000]);
	});

	it("knows its root when the clock of this process is a tick behind", async () => {
		const target = host([row(ROOT, 1, 16), row(100_006_000, ROOT, 30)]);
		trackWindowsServer(ROOT, silent, { now: () => NOW });

		await target.stop();

		expect([...target.alive]).toEqual([]);
	});

	it("leaves what another holder of the root's pid had started, when that holder has ended too", async () => {
		vi.useFakeTimers({ now: NOW });
		const started = host([row(100_006_000, ROOT, 100), row(100_009_100, ROOT, 3_600_500)]);
		let rootAlive = true;
		trackWindowsServer(ROOT, silent, { now: Date.now, isAlive: () => rootAlive });
		rootAlive = false;
		await vi.advanceTimersByTimeAsync(3_601_000);

		await started.stop();

		expect([...started.alive]).toEqual([100_009_100]);
	});

	it("uses the list from before the wait when a new one takes too long", async () => {
		vi.useFakeTimers({ now: NOW });
		const target = host([row(ROOT, 1, -1), row(100_006_000, ROOT, 100), row(100_004_000, ROOT, -90_000)]);
		trackWindowsServer(ROOT, silent, { now: () => NOW, isAlive: () => true });
		const lookup = beginWindowsLookup(ROOT, silent, target.deps);
		target.deps.listWindowsProcesses = () => new Promise(() => {});

		const stopped = target.stop(lookup);
		await vi.advanceTimersByTimeAsync(3_000);
		await stopped;

		expect([...target.alive]).toEqual([100_004_000]);
	});

	it("ends a root that still runs with /T when there is no list in time", async () => {
		vi.useFakeTimers({ now: NOW });
		const target = host([row(ROOT, 1, -1)]);
		const execs: (readonly string[])[] = [];
		target.deps.execFile = async (_file, args) => {
			execs.push(args);
			target.alive.clear();
			return { stdout: "" };
		};
		target.deps.listWindowsProcesses = () => new Promise(() => {});
		trackWindowsServer(ROOT, silent, { now: () => NOW, isAlive: () => true });

		const stopped = target.stop(beginWindowsLookup(ROOT, silent, target.deps));
		await vi.advanceTimersByTimeAsync(3_000);
		await stopped;

		expect(execs).toEqual([["/F", "/T", "/PID", String(ROOT)]]);
	});

	it("says so when processes are left", async () => {
		const target = host([row(ROOT, 1, -1), row(100_006_000, ROOT, 100)], "fails");
		trackWindowsServer(ROOT, silent, { now: () => NOW });

		await target.stop();

		expect(target.errors).toEqual([
			"taskkill failed for an MCP server",
			"processes of a stopped MCP server still run",
		]);
	});
});

/** A kernel with one job: `members` is what the assignments put into it. */
function jobHost(rows: readonly WindowsProcessRow[], options: { readonly refuses?: number } = {}) {
	const members = new Set<number>();
	const calls: string[] = [];
	const kernel: Kernel32Job = {
		CreateJobObjectW: () => 1,
		OpenJobObjectW: () => 1,
		WaitForSingleObject: () => 258,
		SetInformationJobObject: () => 1,
		QueryInformationJobObject: (_job, _class, info) => {
			const view = new DataView(info.buffer);
			view.setUint32(4, members.size, true);
			[...members].forEach((pid, index) => {
				view.setBigUint64(8 + index * 8, BigInt(pid), true);
			});
			return 1;
		},
		OpenProcess: (_access, _inherit, pid) => pid,
		AssignProcessToJobObject: (_job, pid) => {
			if (pid === options.refuses) return 0;
			members.add(Number(pid));
			return 1;
		},
		IsProcessInJob: (_process, _job, result) => {
			new DataView(result.buffer).setInt32(0, 1, true);
			return 1;
		},
		TerminateJobObject: () => {
			members.clear();
			calls.push("terminate");
			return 1;
		},
		CloseHandle: (handle) => {
			if (handle === 1) calls.push("close");
			return 1;
		},
		GetLastError: () => 5,
		GetCurrentProcess: () => -1,
	};
	const startedAt = (pid: number): bigint => rows.find((entry) => entry.pid === pid)?.createdAt ?? 0n;
	const target: WindowsJobHost = {
		kernel,
		processes: { list: () => [...rows], startedAfter: (pid, earlier) => startedAt(pid) >= startedAt(earlier) },
	};
	return { target, members, calls };
}

describe("an MCP server in a Windows job", () => {
	const rows = [
		row(ROOT, 1, 0),
		row(100_007_000, 100_006_000, 20),
		row(100_006_000, ROOT, 10),
		row(100_004_000, ROOT, -90_000),
		// Started by the stranger before it, at a time that would fit.
		row(100_004_100, 100_004_000, 15),
		row(100_008_000, 1, 5),
	];

	it("takes in what the root started before it joined, at any depth, and nothing else", () => {
		const { target, members } = jobHost(rows);

		trackWindowsServer(ROOT, silent, { host: target, now: () => NOW });
		takeWindowsServer(ROOT);

		expect([...members]).toEqual([ROOT, 100_006_000, 100_007_000]);
	});

	it("is ended and closed once when the server stops, also with the root gone", async () => {
		const { target, calls } = jobHost(rows);
		const other = host([]);
		trackWindowsServer(ROOT, silent, { host: target, now: () => NOW });

		await other.stop();
		await other.stop();

		expect(calls).toEqual(["terminate", "close"]);
		expect(other.errors).toEqual([]);
	});

	it("stays when a process the root had started cannot join, takes in the others and names that one", () => {
		const { target, members, calls } = jobHost(rows, { refuses: 100_006_000 });
		const errors: unknown[] = [];

		trackWindowsServer(ROOT, { error: (_message, data) => errors.push(data) }, { host: target, now: () => NOW });

		expect(takeWindowsServer(ROOT)?.job).toBeDefined();
		expect([...members]).toEqual([ROOT, 100_007_000]);
		expect(errors).toEqual([expect.objectContaining({ pid: 100_006_000 })]);
		expect(calls).toEqual([]);
	});

	it("stays and says so when the running processes cannot be listed", () => {
		const { target } = jobHost(rows);
		const errors: string[] = [];
		const processes = {
			...target.processes,
			list: () => {
				throw new Error("no list");
			},
		};

		trackWindowsServer(
			ROOT,
			{ error: (message) => errors.push(message) },
			{ host: { ...target, processes }, now: () => NOW },
		);

		expect(takeWindowsServer(ROOT)?.job).toBeDefined();
		expect(errors).toEqual([expect.stringContaining("may outlive it")]);
	});

	it("takes in a chain of any length", () => {
		const chain = Array.from({ length: 30 }, (_, depth) => row(ROOT + depth, ROOT + depth - 1, depth)).reverse();
		const { target, members } = jobHost(chain);

		trackWindowsServer(ROOT, silent, { host: target, now: () => NOW });
		takeWindowsServer(ROOT);

		expect(members.size).toBe(30);
	});

	it("is dropped and named in the log when the root cannot join", () => {
		const { target, calls } = jobHost(rows, { refuses: ROOT });
		const errors: string[] = [];

		trackWindowsServer(ROOT, { error: (message) => errors.push(message) }, { host: target, now: () => NOW });

		expect(takeWindowsServer(ROOT)?.job).toBeUndefined();
		expect(calls).toEqual(["close"]);
		expect(errors).toHaveLength(1);
	});
});
