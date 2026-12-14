import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { publishTarballs } from "./publish-tarballs.mjs";

const VERSION = "2026.12.14";
const LIVE_ENV = { GITHUB_ACTIONS: "true", GITHUB_REF: "refs/heads/main" };
const sha = (text) => createHash("sha256").update(text).digest("hex");

// A pack-dir as `publish.mjs --pack-dir` writes it: two tarballs and their manifest, in publish order.
function packDir(t, { tamper } = {}) {
	const dir = mkdtempSync(join(tmpdir(), "publish-tarballs-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const packages = ["@code-yeongyu/senpi-ai", "@code-yeongyu/senpi"].map((name, index) => {
		const tarball = `pkg-${index}-${VERSION}.tgz`;
		const bytes = `tarball ${name}`;
		writeFileSync(join(dir, tarball), bytes);
		return { name, version: VERSION, published: false, tarball, sha256: sha(bytes) };
	});
	const manifest = `${JSON.stringify({ version: VERSION, packages: tamper?.(packages) ?? packages }, null, "\t")}\n`;
	writeFileSync(join(dir, "manifest.json"), manifest);
	return { dir, manifestSha256: sha(manifest), packages };
}

// npm and the registry, faked: `published` holds the specs npm already has.
function fakes(published = new Set(), { conflictOn } = {}) {
	const calls = [];
	const npm = (args) => {
		calls.push(args);
		const spec = args.at(-1);
		if (conflictOn && spec.endsWith(conflictOn)) {
			published.add(`@code-yeongyu/senpi@${VERSION}`);
			throw new Error("npm error code EPUBLISHCONFLICT");
		}
	};
	const view = (spec) => (spec.includes("@", 1) ? (published.has(spec) ? VERSION : null) : VERSION);
	return { calls, npm, view };
}

describe("publish-tarballs (senpi#7894)", () => {
	it("publishes each unpublished tarball in manifest order with provenance and skips published ones", (t) => {
		const { dir, manifestSha256 } = packDir(t);
		const { calls, npm, view } = fakes(new Set([`@code-yeongyu/senpi-ai@${VERSION}`]));
		const outcomes = publishTarballs({ dir, version: VERSION, manifestSha256, dryRun: false, env: LIVE_ENV, npm, view, log: () => {} });
		assert.deepEqual(outcomes, [[`@code-yeongyu/senpi-ai@${VERSION}`, "already-published"], [`@code-yeongyu/senpi@${VERSION}`, "published"]]);
		assert.deepEqual(calls, [["publish", "--access", "public", "--tag", "latest", "--provenance", "--ignore-scripts", join(dir, `pkg-1-${VERSION}.tgz`)]]);
	});

	it("dry-runs every tarball without provenance", (t) => {
		const { dir, manifestSha256 } = packDir(t);
		const { calls, npm, view } = fakes();
		publishTarballs({ dir, version: VERSION, manifestSha256, dryRun: true, env: { GITHUB_ACTIONS: "true", GITHUB_REF: "refs/heads/topic" }, npm, view, log: () => {} });
		assert.equal(calls.length, 2);
		for (const call of calls) assert.deepEqual(call.slice(0, 2), ["publish", "--dry-run"]);
		assert.ok(calls.every((call) => !call.includes("--provenance")));
	});

	it("reads a duplicate-version conflict whose version is visible as already published", (t) => {
		const { dir, manifestSha256 } = packDir(t);
		const { npm, view } = fakes(new Set(), { conflictOn: `pkg-1-${VERSION}.tgz` });
		const outcomes = publishTarballs({ dir, version: VERSION, manifestSha256, dryRun: false, env: LIVE_ENV, npm, view, log: () => {} });
		assert.deepEqual(outcomes.at(-1), [`@code-yeongyu/senpi@${VERSION}`, "already-published"]);
	});

	it("refuses a manifest, a tarball or a version that is not what the pack job produced, before publishing anything", (t) => {
		const cases = [
			[(dir) => ({ manifestSha256: "0".repeat(64) }), /manifest\.json sha256/],
			[(dir) => ({ manifestSha256: "not-a-digest" }), /manifest sha256/],
			[(dir, packages) => { writeFileSync(join(dir, packages[1].tarball), "swapped"); return {}; }, /pkg-1-.*sha256 is/],
			[() => ({ version: "2026.12.15" }), /version 2026\.12\.14, this run publishes 2026\.12\.15/],
		];
		for (const [mutate, message] of cases) {
			const { dir, manifestSha256, packages } = packDir(t);
			const { calls, npm, view } = fakes();
			const options = { dir, version: VERSION, manifestSha256, dryRun: false, env: LIVE_ENV, npm, view, log: () => {}, ...mutate(dir, packages) };
			assert.throws(() => publishTarballs(options), message);
			assert.deepEqual(calls, []);
		}
		const traversal = packDir(t, { tamper: (packages) => packages.map((pkg, index) => (index ? { ...pkg, tarball: `../${pkg.tarball}` } : pkg)) });
		assert.throws(() => publishTarballs({ ...traversal, version: VERSION, dryRun: false, env: LIVE_ENV, ...fakes(), log: () => {} }), /not a plain file name/);
		const skew = packDir(t, { tamper: (packages) => packages.map((pkg, index) => (index ? { ...pkg, version: "2026.12.13" } : pkg)) });
		assert.throws(() => publishTarballs({ ...skew, version: VERSION, dryRun: false, env: LIVE_ENV, ...fakes(), log: () => {} }), /not the lockstep version/);
	});

	it("refuses a live publish off main and outside GitHub Actions", (t) => {
		const { dir, manifestSha256 } = packDir(t);
		for (const env of [{ GITHUB_ACTIONS: "true", GITHUB_REF: "refs/heads/topic" }, {}]) {
			const { calls, npm, view } = fakes();
			assert.throws(() => publishTarballs({ dir, version: VERSION, manifestSha256, dryRun: false, env, npm, view, log: () => {} }));
			assert.deepEqual(calls, []);
		}
	});
});
