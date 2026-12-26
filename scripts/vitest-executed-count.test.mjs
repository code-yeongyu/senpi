import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./vitest-executed-count.mjs", import.meta.url));
const FILE = "test/suite/regressions/9094-bundled-shell-windows.test.ts";
const WINDOWS_NAME = `D:\\a\\senpi\\packages\\coding-agent\\${FILE.replaceAll("/", "\\")}`;
const results = (...statuses) => statuses.map((status) => ({ status }));
const passed = (count) => results(...Array(count).fill("passed"));
const report = (assertionResults, { name = WINDOWS_NAME, status = "passed" } = {}) => ({
	testResults: [{ name, status, assertionResults }],
});

function judge(content, { expect = "6" } = {}) {
	const dir = mkdtempSync(join(tmpdir(), "vitest-executed-count-"));
	try {
		const file = join(dir, "report.json");
		if (content !== undefined) writeFileSync(file, JSON.stringify(content));
		return spawnSync(process.execPath, [script, "--report", file, "--file", FILE, "--expect", expect], { encoding: "utf8" });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

for (const [platform, name] of [["Windows", WINDOWS_NAME], ["POSIX", `/repo/packages/coding-agent/${FILE}`]]) {
	test(`accepts exactly the expected passed tests under a ${platform} path`, () => {
		const { status, stdout, stderr } = judge(report(passed(6), { name }));
		assert.equal(status, 0, stderr);
		assert.equal(stdout, "bundled-shell-windows: 6 passed, 0 skipped\n");
	});
}

for (const [name, content, reason] of [
	["a file that collected no test", report([]), /0 of 6 ran/],
	["a report without the file", report(passed(6), { name: "/repo/test/other.test.ts" }), /0 of 6 ran/],
	["a file whose name only ends the same way", report(passed(6), { name: `/repo/not${FILE}` }), /0 of 6 ran/],
	["a fully skipped file", report(results(...Array(6).fill("skipped"))), /0 of 6 ran/],
	["one skipped test", report([...passed(5), ...results("skipped")]), /5 of 6 ran/],
	["a skipped test beside the expected count", report([...passed(6), ...results("skipped")]), /7 results for 6/],
	["one failed test", report([...passed(5), ...results("failed")], { status: "failed" }), /1 of 6 failed/],
	["fewer tests than expected", report(passed(5)), /5 of 6 ran/],
	["more tests than expected", report(passed(7)), /7 of 6 ran/],
	["a file that failed outside its tests", report(passed(6), { status: "failed" }), /finished as failed/],
	["two files with the same path", { testResults: [...report(passed(6)).testResults, ...report(passed(6)).testResults] }, /2 files/],
	["a missing report", undefined, /ENOENT/],
]) {
	test(`rejects ${name}`, () => {
		const { status, stderr } = judge(content);
		assert.equal(status, 1);
		assert.match(stderr, reason);
	});
}

test("rejects an expected count that would accept an empty run", () => {
	for (const expect of ["0", "", "six"]) {
		const { status, stderr } = judge(report([]), { expect });
		assert.equal(status, 1, expect);
		assert.match(stderr, /positive integer/);
	}
});
