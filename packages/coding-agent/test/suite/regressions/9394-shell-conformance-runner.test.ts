import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
	chmodSync,
	createReadStream,
	existsSync,
	globSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WindowsProcessRow } from "@earendil-works/pi-agent-core/node";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type ProcessHost, systemHost } from "../../shell-conformance/case-processes.ts";
import { type ConformanceCase, conformanceCases } from "../../shell-conformance/cases.ts";
import { runCase } from "../../shell-conformance/run-case.ts";

// senpi#9394: a cleanup error replaced the first error of a case, and a failed case left its children running.
let root = "";
let leaked: number[] = [];
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "run-case-"));
	vi.stubEnv("TMPDIR", root);
	leaked = [];
});
afterEach(() => {
	for (const pid of leaked)
		try {
			process.kill(pid, "SIGKILL");
		} catch {}
	for (const locked of globSync(join(root, "*", "locked"))) chmodSync(locked, 0o755);
	rmSync(root, { recursive: true, force: true });
});
function caseOf(id: string, script: string): ConformanceCase {
	const c = conformanceCases.find((entry) => entry.id === id);
	if (!c) throw new Error(`no case ${id}`);
	return { ...c, script };
}
const failureOf = (run: Promise<unknown>) =>
	run.then(
		() => "passed",
		(error: unknown) => String(error),
	);
const lockDirectory = "mkdir locked; touch locked/file; chmod 555 locked";

/** A child that holds the write end of a FIFO: its first line says it runs, the end of the stream says it is gone. */
function watchedChild() {
	const fifo = join(root, "fifo");
	execFileSync("mkfifo", [fifo]);
	const stream = createReadStream(fifo, "utf8");
	const started = once(stream, "data").then(([line]) => {
		leaked.push(Number(line));
	});
	const script = `bash -c 'echo $$; exec sleep 300' > '${fifo}' 2>/dev/null &`;
	const ended = once(stream, "end");
	const gone = () =>
		Promise.race([
			ended,
			once(AbortSignal.timeout(5000), "abort").then(() => {
				throw new Error("the child is still running");
			}),
		]);
	return { script, started, gone };
}

describe("a failed case on POSIX", () => {
	it("reports its first error before the cleanup error", async () => {
		const failure = await failureOf(runCase("/bin/bash", caseOf("W07", `${lockDirectory}; echo no-such-file`)));

		expect(failure).toMatch(
			/W07: the case failed after \d+ ms: AssertionError[\s\S]*then removing its directory failed after \d+ ms: Error: EACCES/,
		);
	});

	it("ends the shell and its child when the deadline passes", async () => {
		const child = watchedChild();
		const deadline = Promise.withResolvers<() => void>();
		const host: ProcessHost = {
			...systemHost,
			after(_ms, fire) {
				deadline.resolve(fire);
				return () => {};
			},
		};
		const failure = failureOf(runCase("/bin/bash", caseOf("C01", `${child.script} wait`), host));
		await child.started;
		(await deadline.promise)();

		expect(await failure).toContain("did not end by the 15000 ms case deadline");
		await child.gone();
	});

	it("ends what an exited shell left when only the cleanup fails", async () => {
		const child = watchedChild();
		const failure = await failureOf(runCase("/bin/bash", caseOf("C01", `${child.script} ${lockDirectory}`)));

		expect(failure).toMatch(/C01: removing its directory failed after \d+ ms: Error: EACCES/);
		await child.started;
		await child.gone();
	});
});

describe("W07", () => {
	const makeFile = (directory: string) => caseOf("W07", `echo 1; mktemp -p "${directory}"`);

	it("accepts another spelling of the TEMP directory and refuses another directory", async () => {
		mkdirSync(join(root, "long-name"));
		symlinkSync(join(root, "long-name"), join(root, "SHORT~1"));
		vi.stubEnv("TMPDIR", join(root, "SHORT~1"));

		const result = await runCase("/bin/bash", makeFile("$(realpath $TEMP)"));
		expect(result.stdout.toString()).toBe("1\n");
		expect(await failureOf(runCase("/bin/bash", makeFile(root)))).toContain("Expected values to be strictly equal");
	});
});

/** Windows as W08 sees it: the shell is a real process, its children and the clock exist only here. */
function virtualWindows(options: { listingMs: number; pingsAt: number; missesChildrenOnce?: boolean }) {
	let clock = 1_800_000_000_000;
	let listings = 0;
	let shell = 0;
	let running: WindowsProcessRow[] = [];
	const kills: string[][] = [];
	const row = (pid: number, parentPid: number, name: string, afterMs: number): WindowsProcessRow => ({
		pid,
		parentPid,
		name,
		createdAt: BigInt(clock + afterMs + 11_644_473_600_000) * 10_000n,
	});
	const end = (pids: number[]) => {
		if (pids.includes(shell) && running.some(({ pid }) => pid === shell)) process.kill(shell, "SIGKILL");
		running = running.filter(({ pid }) => !pids.includes(pid));
	};
	const host: ProcessHost = {
		platform: "win32",
		spawn: ((command: string, args: string[], spawnOptions: object) => {
			const child = spawn(command, args, spawnOptions);
			shell = child.pid ?? 0;
			leaked.push(shell);
			running = [
				row(shell, process.pid, "bash.exe", 0),
				row(9_000_001, shell, "cmd.exe", 20),
				row(9_000_002, shell, "cmd.exe", 20),
				row(9_000_003, 9_000_001, "PING.EXE", 40),
			];
			return child;
		}) as typeof spawn,
		now: () => clock,
		after: () => () => {},
		list(timeoutMs) {
			listings++;
			if (listings === options.pingsAt) running.push(row(9_000_004, 9_000_002, "PING.EXE", 60));
			clock += Math.min(options.listingMs, timeoutMs);
			return options.listingMs > timeoutMs ? undefined : [...running];
		},
		taskkill(args) {
			kills.push([...args]);
			// /T walks from the root, so it ends nothing once the root is gone.
			if (args.includes("/T")) end(running.some(({ pid }) => pid === shell) ? running.map(({ pid }) => pid) : []);
			else if (options.missesChildrenOnce && kills.length === 1) end([shell]);
			else end(args.map(Number));
			throw new Error('taskkill exited 128: The process "9000001" not found.');
		},
	};
	return { host, kills, left: () => running.map(({ name }) => name) };
}

describe("W08 on a virtual Windows", () => {
	const w08 = caseOf("W08", "exec sleep 300");

	it("passes once both pings ran and the tree is gone, whatever taskkill says about a process that ended first", async () => {
		const windows = virtualWindows({ listingMs: 1000, pingsAt: 3 });

		await runCase("/bin/bash", w08, windows.host);
		expect(windows.kills).toHaveLength(1);
		expect(windows.left()).toEqual([]);
	});

	it("names every listing and what it saw when the pings do not appear, and ends the tree", async () => {
		const windows = virtualWindows({ listingMs: 5000, pingsAt: 0 });
		const failure = await failureOf(runCase("/bin/bash", w08, windows.host));

		expect(failure).toMatch(
			/W08: the case failed after 15000 ms: Error: found 1 of 2 ping\.exe by the case deadline; tree: bash\.exe/,
		);
		expect(failure).toContain("process listings: 5000 ms, 5000 ms, 5000 ms, 4000 ms (failed)");
		expect(windows.left()).toEqual([]);
	});

	it("names the processes a kill missed and ends them after the shell has exited", async () => {
		const windows = virtualWindows({ listingMs: 1000, pingsAt: 1, missesChildrenOnce: true });
		const failure = await failureOf(runCase("/bin/bash", w08, windows.host));

		expect(failure).toMatch(
			/W08: the case failed after \d+ ms: Error: still running after the kill: cmd\.exe\(pid 9000001.*PING\.EXE/,
		);
		expect(failure).toMatch(/taskkill \/F \/PID \d+ \/PID 9000001 .* at \d+ ms: Error: taskkill exited 128/);
		expect(failure).toMatch(/left when the case ended: cmd\.exe\(pid 9000001/);
		expect(windows.left()).toEqual([]);
	});

	it("reports a listing cut off at the deadline as the first error and still ends the tree", async () => {
		const windows = virtualWindows({ listingMs: 20_000, pingsAt: 1 });
		const failure = await failureOf(runCase("/bin/bash", w08, windows.host));

		expect(failure).toMatch(
			/W08: the case failed after 15000 ms: Error: Windows process listing failed after 15000 ms of 15000 ms\nthen ending its processes failed/,
		);
		expect(windows.left()).toEqual([]);
		expect(existsSync(root) && globSync(join(root, "senpi-shell-*"))).toEqual([]);
	});
});
