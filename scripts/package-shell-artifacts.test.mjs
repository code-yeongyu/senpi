import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { packageShellArtifacts } from "./package-shell-artifacts.mjs";

test("packages both verified Windows shell artifacts with platform gates and digests", () => {
	const root = mkdtempSync(join(tmpdir(), "senpi-shell-package-"));
	try {
		for (const target of ["win32-x64", "win32-arm64"]) {
			const dir = join(root, "in", target);
			mkdirSync(join(dir, "tools"), { recursive: true });
			const files = {};
			for (const file of ["bash.exe", "sh.exe", "tools/timeout.exe", "LICENSE", "THIRD-PARTY-NOTICES.txt"]) {
				writeFileSync(join(dir, file), `${target}:${file}`);
				const bytes = readFileSync(join(dir, file));
				files[file] = { sha256: createHash("sha256").update(bytes).digest("hex"), size: bytes.length };
			}
			writeFileSync(join(dir, "manifest.json"), JSON.stringify({ target, files }));
		}
		const result = packageShellArtifacts({ artifactRoot: join(root, "in"), out: join(root, "out") });
		assert.equal(result.version, "1.0.0");
		assert.equal(result.files.length, 12);
		for (const [target, cpu] of [["win32-x64", "x64"], ["win32-arm64", "arm64"]]) {
			const pkg = JSON.parse(readFileSync(join(root, "out", target, "package.json")));
			assert.equal(pkg.version, "1.0.0");
			assert.deepEqual(pkg.os, ["win32"]);
			assert.deepEqual(pkg.cpu, [cpu]);
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
