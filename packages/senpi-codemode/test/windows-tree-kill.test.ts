import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { listWindowsRows, type RunWindowsTool, killWindowsTree } from "../src/kernels/js/windows-tree-kill-shared.mjs";
import * as hostCopy from "../src/kernels/js/windows-tree-kill-host.ts";

type TreeKill = Pick<typeof hostCopy, "windowsTreeKillArgs" | "windowsTreeKillPids">;

// The worker imports the plain-JS copy; .ts files may not import .js, so it is loaded by URL like worker-shell-capture.js.
const workerCopyUrl = pathToFileURL(join(process.cwd(), "src", "kernels", "js", "windows-tree-kill.js")).href;

const hostCopyUrl = pathToFileURL(join(process.cwd(), "src", "kernels", "js", "windows-tree-kill-host.ts")).href;
const bunAvailable = spawnSync("bun", ["--version"], { encoding: "utf8" }).status === 0;

function isTreeKill(value: unknown): value is TreeKill {
	return (
		typeof value === "object" &&
		value !== null &&
		"windowsTreeKillArgs" in value &&
		typeof value.windowsTreeKillArgs === "function" &&
		"windowsTreeKillPids" in value &&
		typeof value.windowsTreeKillPids === "function"
	);
}

function row(pid: number, parentPid: number, createdAt: number, name = "node.exe") {
	return { pid, parentPid, createdAt: BigInt(createdAt), name };
}

const SELF = 5000;
const host = [
	row(896, 776, 100, "wininit.exe"),
	row(1008, 896, 110, "services.exe"),
	row(6952, 1008, 400, "Runner.Listener.exe"),
	row(SELF, 6952, 500, "bun.exe"),
];

const copies: { name: string; module: TreeKill | undefined }[] = [
	{ name: "host copy", module: hostCopy },
	{ name: "worker copy", module: undefined },
];

beforeAll(async () => {
	const loaded: unknown = await import(workerCopyUrl);
	if (!isTreeKill(loaded)) throw new Error("windows-tree-kill.js does not export the tree kill plan");
	const worker = copies[1];
	if (worker) worker.module = loaded;
});

describe.each(copies)("codemode Windows tree kill, $name (senpi#2999)", (copy) => {
	const plan = (): TreeKill => {
		if (!copy.module) throw new Error(`${copy.name} not loaded`);
		return copy.module;
	};
	it("#given a kernel child on wininit's recycled parent pid #when its tree is planned #then the system tree stays out", () => {
		// given
		const rows = [...host, row(776, SELF, 600, "python.exe"), row(7100, 776, 610)];

		// when
		const pids = plan().windowsTreeKillPids(rows, 776, SELF);

		// then
		expect([...pids].sort((a, b) => a - b)).toEqual([776, 7100]);
	});

	it("#given a protected image under the root #when planned #then only the root is killed", () => {
		// given
		const rows = [...host, row(7000, SELF, 600, "python.exe"), row(7400, 7000, 610, "svchost.exe")];

		// when / then
		expect(plan().windowsTreeKillPids(rows, 7000, SELF)).toEqual([7000]);
	});

	it("#given the root is an ancestor of this process #when planned #then nothing is killed", () => {
		// when / then
		expect(plan().windowsTreeKillPids(host, 6952, SELF)).toEqual([]);
	});

	it("#given a listing or none #when kill args are built #then pids are named without /T, or /T on the root alone", () => {
		// given
		const rows = [...host, row(7000, SELF, 600), row(7010, 7000, 610)];

		// when / then
		expect(plan().windowsTreeKillArgs(7000, rows, SELF)).toEqual(["/F", "/PID", "7000", "/PID", "7010"]);
		expect(plan().windowsTreeKillArgs(7000, undefined, SELF)).toEqual(["/F", "/T", "/PID", "7000"]);
	});

	it("#given an older process that names the root's recycled pid #when planned #then it is not adopted", () => {
		// given
		const rows = [...host, row(7000, SELF, 600, "python.exe"), row(7200, 7000, 450, "older.exe")];

		// when / then
		expect(plan().windowsTreeKillPids(rows, 7000, SELF)).toEqual([7000]);
	});

	it("#given the root is no longer listed #when planned #then nothing is killed", () => {
		// when / then
		expect(plan().windowsTreeKillPids(host, 7000, SELF)).toEqual([]);
	});
});

// senpi#9446
describe("codemode Windows tree kill, system programs", () => {
	const LISTING = [...host, row(7000, SELF, 600)]
		.map((entry) => `${entry.pid} ${entry.parentPid} ${entry.createdAt} ${entry.name}`)
		.join("\r\n");
	const failure = (code: string | number) => Object.assign(new Error(`Command failed: ${code}`), { code });
	let root: string;
	let powershell: string;
	let taskkill: string;
	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "senpi-9446-"));
		powershell = join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
		taskkill = join(root, "System32", "taskkill.exe");
		mkdirSync(dirname(powershell), { recursive: true });
		for (const file of [powershell, taskkill]) writeFileSync(file, "");
		vi.stubEnv("SystemRoot", root);
	});
	afterEach(() => {
		vi.unstubAllEnvs();
		rmSync(root, { recursive: true, force: true });
	});

	async function kill(answers: { listing?: Error | string; taskkill?: Error }) {
		const started: { file: string; args: readonly string[] }[] = [];
		const reports: string[] = [];
		const run: RunWindowsTool = (file, args, _options, done) => {
			started.push({ file, args });
			const answer = file === powershell ? (answers.listing ?? LISTING) : (answers.taskkill ?? "");
			if (typeof answer === "string") done(null, answer, "");
			else done(answer, "", "Access is denied.\r\n");
		};
		await killWindowsTree(7000, { run, report: (message) => reports.push(message), selfPid: SELF });
		return { started, reports };
	}

	it("start by full path, and a clean kill reports nothing", async () => {
		const { started, reports } = await kill({});

		expect(started.map(({ file }) => file)).toEqual([powershell, taskkill]);
		expect(started[1]?.args).toEqual(["/F", "/PID", "7000"]);
		expect(reports).toEqual([]);
	});

	it("a failed listing is reported and only then falls back to /T", async () => {
		const { started, reports } = await kill({ listing: failure(5) });

		expect(started[1]?.args).toEqual(["/F", "/T", "/PID", "7000"]);
		expect(reports).toEqual([expect.stringMatching(/powershell\.exe exited with code 5: Access is denied\./)]);
	});

	it.each([
		["cannot be started", failure("ENOENT"), 1],
		["is refused", failure(1), 1],
		["finds the tree already gone", failure(128), 0],
	])("a taskkill that %s is reported unless nothing was left", async (_name, error, count) => {
		const { reports } = await kill({ taskkill: error });

		expect(reports).toHaveLength(count);
	});

	it("the listing is refused with the reason, never answered as empty", async () => {
		await expect(listWindowsRows((_file, _args, _options, done) => done(null, "", ""))).rejects.toThrow(
			"powershell.exe listed no process",
		);
	});

	// In its own process: Vitest would transform the whole host package for the logger. Never on Windows, where it could
	// find the real taskkill.
	it.skipIf(!bunAvailable || process.platform === "win32")("the host writes each problem to the session log", () => {
		const driver = join(root, "driver.ts");
		const kill = `const { killWindowsTree } = await import(${JSON.stringify(hostCopyUrl)});\nawait killWindowsTree(7000);\n`;
		writeFileSync(driver, `process.env.PATH = "";\ndelete process.env.SystemRoot;\n${kill}process.exit(0);\n`);

		const run = spawnSync("bun", [driver], {
			encoding: "utf8",
			timeout: 25_000,
			env: { ...process.env, SENPI_CODING_AGENT_DIR: root },
		});

		expect(run.status, run.stderr).toBe(0);
		expect(
			readFileSync(join(root, "logs", "session.log"), "utf8")
				.trim()
				.split("\n"),
		).toEqual([
			expect.stringMatching(/"codemode_windows_tree_kill_problem".*powershell\.exe could not run: ENOENT/),
			expect.stringMatching(/"codemode_windows_tree_kill_problem".*taskkill\.exe could not run: ENOENT/),
		]);
	});
});
