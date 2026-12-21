import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";

test("records both verified artifact manifests and clears the candidate pin", () => {
	const root = mkdtempSync(join(tmpdir(), "senpi-shell-record-"));
	try {
		const repo = join(root, "repo");
		mkdirSync(join(repo, "scripts"), { recursive: true });
		mkdirSync(join(repo, "native/shell"), { recursive: true });
		mkdirSync(join(repo, "packages/coding-agent/src/utils"), { recursive: true });
		cpSync("scripts/record-shell-publish.mjs", join(repo, "scripts/record-shell-publish.mjs"));
		writeFileSync(join(repo, "native/shell/pin.json"), JSON.stringify({ candidate: { commit: "a".repeat(40) }, published: null }));
		writeFileSync(join(repo, "packages/coding-agent/src/utils/bundled-shell-pin.generated.ts"), "export const BUNDLED_SHELL_PIN = null;\n");
		for (const target of ["win32-x64", "win32-arm64"]) {
			const dir = join(root, "artifacts", target); mkdirSync(join(dir, "tools"), { recursive: true });
			const files = {};
			for (const file of ["bash.exe", "sh.exe", "tools/timeout.exe", "LICENSE", "THIRD-PARTY-NOTICES.txt"]) { writeFileSync(join(dir, file), file); const b = readFileSync(join(dir, file)); files[file] = { sha256: createHash("sha256").update(b).digest("hex"), size: b.length }; }
			writeFileSync(join(dir, "manifest.json"), JSON.stringify({ target, upstream: { commit: "a".repeat(40) }, files }));
		}
		const result = spawnSync(process.execPath, [join(repo, "scripts/record-shell-publish.mjs"), "--artifact-root", join(root, "artifacts"), "--commit", "a".repeat(40), "--tag", "v19.8.6", "--version", "1.0.0"], { encoding: "utf8" });
		assert.equal(result.status, 0, result.stderr);
		const pin = JSON.parse(readFileSync(join(repo, "native/shell/pin.json")));
		assert.equal(pin.candidate, null); assert.equal(pin.published.version, "1.0.0");
	} finally { rmSync(root, { recursive: true, force: true }); }
});
