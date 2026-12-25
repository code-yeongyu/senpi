#!/usr/bin/env node
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { windowsProcessCreatedAtAsync, windowsTreeKillArgs, windowsTreeKillArgsAsync } from "./windows-process-tree.mjs";

const argsFor = (rows, selfPid = 900) => windowsTreeKillArgs(100, () => ({ status: 0, stdout: rows }), selfPid);

test("a recycled root or intermediate parent cannot adopt older unrelated processes", () => {
	const rows = [
		"104 101 220 child.exe",
		"102 100 50 unrelated.exe",
		"103 101 150 unrelated.exe",
		"101 100 210 node.exe",
		"100 1 200 bun.exe",
	].join("\n");
	assert.deepEqual(argsFor(rows), ["/F", "/PID", "100", "/PID", "101", "/PID", "104"]);
});

test("unknown creation times cannot prove descendant membership", () => {
	assert.deepEqual(argsFor("100 1 200 bun.exe\n101 100 0 child.exe"), ["/F", "/PID", "100"]);
	assert.deepEqual(argsFor("100 1 0 bun.exe\n101 100 210 child.exe"), ["/F", "/PID", "100"]);
});

test("a protected descendant or own ancestor refuses the tree", () => {
	assert.deepEqual(argsFor("100 1 200 bun.exe\n101 100 210 svchost.exe"), ["/F", "/PID", "100"]);
	assert.deepEqual(argsFor("100 1 200 bun.exe\n101 100 210 node.exe\n900 101 220 test.exe"), []);
	assert.deepEqual(argsFor("100 1 200 svchost.exe"), []);
});

test("a missing root is not killed and listing failure never delegates an unchecked tree", () => {
	assert.deepEqual(argsFor("101 1 210 child.exe"), []);
	for (const result of [{ status: 1 }, { status: 0, stdout: "bad output" }, { status: null, error: new Error("unavailable") }]) {
		assert.deepEqual(windowsTreeKillArgs(100, () => result), ["/F", "/PID", "100"]);
	}
});

test("invalid or own root PIDs never execute a process probe", () => {
	for (const pid of [0, -1, Number.NaN, process.pid]) {
		assert.deepEqual(windowsTreeKillArgs(pid, () => assert.fail("unexpected probe")), []);
	}
});

const identified = (rows) => windowsTreeKillArgs(100, () => ({ status: 0, stdout: rows }), 900, 200n);

test("with a recorded root identity the root is never listed and its descendants survive its exit", () => {
	const ours = "100 1 200 bun.exe\n101 100 210 node.exe\n104 101 220 child.exe";
	assert.deepEqual(identified(ours), ["/F", "/PID", "101", "/PID", "104"]);
	assert.deepEqual(identified("101 100 210 node.exe\n104 101 220 child.exe"), ["/F", "/PID", "101", "/PID", "104"]);
});

test("with a recorded root identity a stranger on the reused PID and its children are skipped", () => {
	const reused = "100 1 300 stranger.exe\n105 100 310 stranger-child.exe\n101 100 210 node.exe";
	assert.deepEqual(identified(reused), ["/F", "/PID", "101"]);
});

// senpi#9454: "nothing to end" and "could not find out" must not look alike to the stop that reports it.
test("with a recorded root identity an unknown tree is told apart from an empty one", () => {
	assert.deepEqual(identified("900 1 100 bun.exe"), []);
	assert.throws(() => identified("bad output"), /listed no processes/);
	assert.throws(() => identified("101 100 210 lsass.exe"), /lsass\.exe \(101\)/);
	assert.throws(() => windowsTreeKillArgs(100, () => ({ error: new Error("no listing") }), 900, 200n), /no listing/);
});

test("the creation-time reader accepts only a positive FILETIME", async () => {
	const reading = (out, error = null) => windowsProcessCreatedAtAsync(100, (_file, _args, _options, cb) => cb(error, out));
	assert.equal(await reading("133000000000000000\r\n"), 133000000000000000n);
	await assert.rejects(reading(""), /no start time for process 100/);
	await assert.rejects(reading("0"), /no start time for process 100/);
	await assert.rejects(reading("x", new Error("denied")), /denied/);
});

// senpi#9439: loading a cmdlet module can outlast the lookup limits, and the creation times are compared for equality.
test("the identity query and the listings load no cmdlet module and convert creation times alike", async () => {
	const queries = [];
	const runAsync = (file, args, _options, cb) => {
		if (file.endsWith("cscript.exe")) return cb(new Error("the script host is switched off"));
		queries.push(args.at(-1));
		cb(null, args.at(-1).includes("ProcessId=100") ? "200" : "101 7 210 other.exe");
	};
	await windowsProcessCreatedAtAsync(100, runAsync);
	await windowsTreeKillArgsAsync(100, runAsync, 900, 200n);
	windowsTreeKillArgs(100, (_file, args) => {
		queries.push(args.at(-1));
		return { status: 1 };
	});
	assert.equal(queries.length, 3);
	const conversions = queries.map((query) => {
		const cmdlets = query.match(/\b[a-z]+-[a-z]+\b/giu) ?? [];
		assert.deepEqual(cmdlets.filter((name) => !["ForEach-Object", "Where-Object"].includes(name)), []);
		assert.match(query, /^\(\[wmisearcher\]'SELECT [^']*\bCreationDate\b[^']* FROM Win32_Process\b/u);
		// Off by the zone offset, which a Windows runner on UTC cannot show.
		assert.doesNotMatch(query, /ManagementDateTimeConverter/u);
		return query.match(/\$c = if .*?\.ToFileTimeUtc\(\) \} else \{ 0 \}/u)?.[0];
	});
	assert.match(conversions[0] ?? "", /\.AddMinutes\(-\[int\]\$d\.Substring\(21\)\), 'Utc'\)/u);
	assert.deepEqual(conversions, Array(3).fill(conversions[0]));
	assert.match(queries[0], / WHERE ProcessId=100'/u);
	for (const listing of queries.slice(1)) assert.match(listing, /-ne \$PID\b/u);
});

/** Runs the shipped script as cscript.exe would, on the given Win32_Process rows; its output, or its exit code. */
function processListOutput(processes, ...args) {
	const seen = { out: "", queries: [] };
	const condition = Object.defineProperty((index) => args[index], "length", { value: args.length });
	runInNewContext(readFileSync(new URL("../packages/pty/runtime/windows-process-list.jscript", import.meta.url), "utf8"), {
		WScript: {
			Arguments: condition,
			StdOut: { WriteLine: (text) => (seen.out += text) },
			StdErr: { WriteLine: (text) => (seen.error = text) },
			Quit: (code) => (seen.exitCode = code),
		},
		GetObject: () => ({
			ExecQuery: (query) => {
				seen.queries.push(query);
				if (processes instanceof Error) throw processes;
				return processes;
			},
		}),
		Enumerator: class {
			index = 0;
			constructor(rows) {
				this.rows = rows;
			}
			atEnd = () => this.index >= this.rows.length;
			moveNext = () => this.index++;
			item = () => this.rows[this.index];
		},
	});
	return seen;
}

// senpi#9474: the script host's answer replaces PowerShell's, so its creation times must be the same FILETIMEs.
test("the script lists processes with exact creation times in every time zone", () => {
	const created = BigInt(Date.UTC(2026, 11, 22, 15, 49, 47)) * 10_000n + 116_444_736_000_000_000n + 4_068_510n;
	const at = (CreationDate, Name = "node.exe") => ({ ProcessId: 101, ParentProcessId: 100, CreationDate, Name });
	for (const date of ["20261222154947.406851+000", "20261222074947.406851-480", "20261223004947.406851+540"]) {
		assert.equal(processListOutput([at(date)]).out, `101 100 ${created} node.exe`);
		assert.equal(processListOutput([at(date)], "ProcessId=101").out, String(created));
	}
	assert.match(processListOutput([], "ProcessId=101").queries[0], / WHERE ProcessId=101$/u);
	assert.equal(processListOutput([], "ProcessId=101").out, "0");
	assert.equal(processListOutput([at(null, "\u00e9 x.exe")]).out, "101 100 0 ? x.exe");
	const failed = processListOutput(new Error("Access denied"));
	assert.deepEqual([failed.out, failed.error, failed.exitCode], ["", "Access denied", 1]);
});
