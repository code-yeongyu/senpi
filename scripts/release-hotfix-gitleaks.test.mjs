import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { hotfixToolingPaths } from "./release-hotfix.mjs";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const CONFIG = join(ROOT, "scripts/hotfix-gitleaks.toml");
const GITLEAKS_BIN = process.env.SENPI_GITLEAKS_BIN ?? "gitleaks";

function hasGitleaks() {
	try {
		execFileSync(GITLEAKS_BIN, ["version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

describe("hotfix gitleaks config (senpi#8581)", () => {
	it("hotfixToolingPaths includes scripts/hotfix-gitleaks.toml when present", () => {
		const files = new Map([
			[".github/workflows/publish-npm.yml", "node scripts/release.mjs"],
			["scripts/release.mjs", "export {};"],
			["scripts/hotfix-gitleaks.toml", "[extend]\nuseDefault = true\n"],
		]);
		const paths = hotfixToolingPaths({ ref: "HEAD", show: (_r, p) => files.get(p) ?? null });
		assert.ok(paths.includes("scripts/hotfix-gitleaks.toml"));
	});

	it("exempts 64-hex SHA-256 digests in .manifest.json while still catching secrets", { skip: !hasGitleaks() }, () => {
		const repo = mkdtempSync(join(tmpdir(), "senpi-gl-test-"));
		after(() => rmSync(repo, { recursive: true, force: true }));
		const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
		git("init", "-q", "-b", "main");
		git("config", "user.name", "Test");
		git("config", "user.email", "test@example.com");
		writeFileSync(join(repo, "README.md"), "base\n");
		git("add", "-A");
		git("commit", "-q", "-m", "base");
		const base = git("rev-parse", "HEAD").trim();

		const manifestDir = join(repo, "packages/ai/src/providers/data");
		mkdirSync(manifestDir, { recursive: true });
		const fakeSha = "a1b2c3d4e5f60718293a4b5c6d7e8f90123456789abcdef0123456789abcdef0";
		writeFileSync(
			join(manifestDir, ".manifest.json"),
			JSON.stringify({ schemaVersion: 3, files: { "openai.json": { sha256: fakeSha } } }, null, 2) + "\n",
		);
		git("add", "-A");
		git("commit", "-q", "-m", "update manifest sha256");

		// Must pass with 0 leaks on the manifest SHA-256 update
		execFileSync(GITLEAKS_BIN, ["git", "--no-banner", "--redact", "--config", CONFIG, `--log-opts=${base}..HEAD`, "."], {
			cwd: repo,
			stdio: "pipe",
		});

		// Must STILL fail when a real-shaped secret is committed elsewhere
		const syntheticSecret = ["ghp", "_", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join("");
		writeFileSync(join(repo, "leak.txt"), `token=${syntheticSecret}\n`);
		git("add", "-A");
		git("commit", "-q", "-m", "add secret");
		assert.throws(() =>
			execFileSync(GITLEAKS_BIN, ["git", "--no-banner", "--redact", "--config", CONFIG, `--log-opts=${base}..HEAD`, "."], {
				cwd: repo,
				stdio: "pipe",
			}),
		);
	});
});
