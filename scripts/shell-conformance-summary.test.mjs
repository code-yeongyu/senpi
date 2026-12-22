import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./shell-conformance-summary.mjs", import.meta.url));
const run = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });

function judge(log, leg = "git-free") {
	const dir = mkdtempSync(join(tmpdir(), "shell-conformance-summary-"));
	try {
		const file = join(dir, "conformance.log");
		writeFileSync(file, log);
		return run("--log", file, "--leg", leg, "--artifact", "senpi-shell-win32-x64");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

test("accepts a full leg, colored the way PowerShell writes stderr", () => {
	const { status, stdout } = judge("noise\r\n\x1b[31;1mCONFORMANCE leg=git-free cases=31 expected=31 passed=31 failed=0\x1b[0m\r\n");
	assert.equal(status, 0);
	assert.match(stdout, /cases=31 .*artifact=senpi-shell-win32-x64/);
});

for (const [name, log, reason] of [
	["a failed case", "CONFORMANCE leg=git-free cases=31 expected=31 passed=30 failed=1\n", /1 cases failed/],
	["fewer cases than the table has", "CONFORMANCE leg=git-free cases=30 expected=31 passed=30 failed=0\n", /30 of 31/],
	["an empty table", "CONFORMANCE leg=git-free cases=0 expected=0 passed=0 failed=0\n", /0 of 0/],
	["a log without a summary", "all good\n", /found 0/],
	["two summaries", "CONFORMANCE leg=git-free cases=1 expected=1 passed=1 failed=0\n".repeat(2), /found 2/],
	["the other leg's log", "CONFORMANCE leg=oracle cases=17 expected=17 passed=17 failed=0\n", /from leg oracle/],
	["a malformed summary", "CONFORMANCE leg=git-free cases=31\n", /unreadable summary/],
]) {
	test(`rejects ${name}`, () => {
		const { status, stderr } = judge(log);
		assert.equal(status, 1);
		assert.match(stderr, reason);
	});
}

test("input check needs an artifact for the git-free leg only", () => {
	const missing = run("--check-inputs", "--leg", "git-free", "--artifact", "");
	assert.equal(missing.status, 1);
	assert.match(missing.stderr, /needs an artifact/);
	assert.equal(run("--check-inputs", "--leg", "oracle", "--artifact", "").status, 0);
	assert.equal(run("--check-inputs", "--leg", "other", "--artifact", "x").status, 1);
});
