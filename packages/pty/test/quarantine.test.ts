import childProcess, { execFileSync, type SpawnSyncReturns, spawnSync } from "node:child_process";
import fs, { appendFileSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isQuarantinedNativeFile, QUARANTINE_ATTRIBUTE } from "../src/quarantine.ts";

const MARKED = { status: 0 };
const UNMARKED = { status: 1, stderr: `xattr: addon.node: No such xattr: ${QUARANTINE_ATTRIBUTE}\n` };
const bunOnMac = process.platform === "darwin" && spawnSync("bun", ["--version"]).status === 0;

let dir: string;
let addon: string;

beforeEach(() => {
	// A file that changed less than 2 s ago is never remembered, so the new files have to look older.
	const now = Date.now;
	vi.spyOn(Date, "now").mockImplementation(() => now() + 60_000);
	dir = mkdtempSync(path.join(tmpdir(), "senpi-pty-quarantine-"));
	addon = path.join(dir, "addon.node");
	writeFileSync(addon, "addon");
});

afterEach(() => {
	vi.restoreAllMocks();
	syncBuiltinESMExports();
	rmSync(dir, { recursive: true, force: true });
});

function answerProbes(...answers: Partial<SpawnSyncReturns<string>>[]) {
	const probe = vi.spyOn(childProcess, "spawnSync");
	for (const answer of answers) probe.mockReturnValueOnce(answer as SpawnSyncReturns<string>);
	syncBuiltinESMExports();
	return probe;
}

function check(file = addon): boolean {
	return isQuarantinedNativeFile(file, "darwin");
}

describe("isQuarantinedNativeFile", () => {
	it("probes an unchanged unmarked file once", () => {
		const probe = answerProbes(UNMARKED);

		expect([check(), check(), check()]).toEqual([false, false, false]);
		expect(probe).toHaveBeenCalledTimes(1);
	});

	it.each([
		["is written to", () => appendFileSync(addon, "!")],
		[
			"is replaced by a file of the same size",
			() => {
				writeFileSync(`${addon}.new`, "other");
				renameSync(`${addon}.new`, addon);
			},
		],
		["gets an attribute file beside it (exFAT)", () => writeFileSync(path.join(dir, "._addon.node"), "mark")],
	])("probes again when the file %s", (_change, change) => {
		answerProbes(UNMARKED, MARKED);

		expect(check()).toBe(false);
		change();
		expect(check()).toBe(true);
	});

	it.each([
		["could not start", { error: new Error("spawn failed"), status: null }],
		["timed out", { error: new Error("ETIMEDOUT"), status: null, signal: "SIGTERM" as const }],
		["was killed", { status: null, signal: "SIGKILL" as const }],
		["could not read the file", { status: 1, stderr: "xattr: [Errno 13] Permission denied: 'addon.node'\n" }],
	])("does not remember a probe that %s", (_failure, failed) => {
		answerProbes(failed, MARKED);

		expect(check()).toBe(false);
		expect(check()).toBe(true);
	});

	it.skipIf(process.platform === "win32")("probes again when a link's target gets an attribute file (exFAT)", () => {
		answerProbes(UNMARKED, MARKED);
		const link = path.join(dir, "link.node");
		symlinkSync(addon, link);

		expect(check(link)).toBe(false);
		writeFileSync(path.join(dir, "._addon.node"), "mark");
		expect(check(link)).toBe(true);
	});

	it.skipIf(process.platform === "win32").each([
		["away and back", true],
		["away for good", false],
	])("answers for the file a link leads to when it is moved %s during the probe", (_move, back) => {
		const other = path.join(dir, "other.node");
		writeFileSync(other, "other");
		const link = path.join(dir, "link.node");
		const pointTo = (target: string) => {
			rmSync(link, { force: true });
			symlinkSync(target, link);
		};
		pointTo(addon);
		const marked = realpathSync(back ? addon : other);
		vi.spyOn(childProcess, "spawnSync").mockImplementation(((_command: string, args: string[]) => {
			pointTo(other);
			const answer = realpathSync(args[2]) === marked ? MARKED : UNMARKED;
			if (back) pointTo(addon);
			return answer;
		}) as unknown as typeof childProcess.spawnSync);
		syncBuiltinESMExports();

		expect([check(link), check(link)]).toEqual([true, true]);
	});

	it("probes again while the attribute file beside it cannot be examined", () => {
		answerProbes(UNMARKED, MARKED);

		expect(check()).toBe(false);
		const stat = fs.statSync;
		vi.spyOn(fs, "statSync").mockImplementation(((file: string, options: object) => {
			if (path.basename(file).startsWith("._")) throw new Error("EIO");
			return stat(file, options);
		}) as typeof fs.statSync);
		syncBuiltinESMExports();
		expect(check()).toBe(true);
	});

	it("probes on every check while an attribute file lies beside it (FAT)", () => {
		writeFileSync(path.join(dir, "._addon.node"), "other attribute");
		answerProbes(UNMARKED, MARKED);

		expect(check()).toBe(false);
		expect(check()).toBe(true);
	});

	it("probes a file on every check until its last change is 2 s old (HFS+)", () => {
		vi.mocked(Date.now).mockRestore();
		answerProbes(UNMARKED, MARKED);

		expect(check()).toBe(false);
		expect(check()).toBe(true);
	});

	it("probes a marked file on every check", () => {
		const probe = answerProbes(MARKED, MARKED, UNMARKED);

		expect([check(), check(), check()]).toEqual([true, true, false]);
		expect(probe).toHaveBeenCalledTimes(3);
	});

	it.runIf(bunOnMac)("finds a new mark behind a linked folder and `..` under Bun", () => {
		const fixture = path.join(import.meta.dirname, "fixtures", "quarantine-link-in-bun.mjs");
		expect(execFileSync("bun", [fixture, dir], { encoding: "utf8" })).toBe("[false,true]");
	});

	it.runIf(process.platform === "darwin")("sees a mark that is added, cleared and added again", () => {
		const xattr = (...args: string[]) => execFileSync("/usr/bin/xattr", [...args, addon]);
		const mark = () => xattr("-w", QUARANTINE_ATTRIBUTE, "0081;00000000;test;");
		const probe = answerProbes();

		expect([check(), check()]).toEqual([false, false]);
		expect(probe).toHaveBeenCalledTimes(1);
		mark();
		expect(check()).toBe(true);
		xattr("-d", QUARANTINE_ATTRIBUTE);
		expect(check()).toBe(false);
		mark();
		expect(check()).toBe(true);
	});
});
