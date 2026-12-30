import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { publishTarballs } from "./publish-tarballs.mjs";

const VERSION = "2026.12.14";
// senpi#9326: a live publish runs on its release tag, so npm provenance records the tag commit as gitCommit.
const LIVE_ENV = { GITHUB_ACTIONS: "true", GITHUB_REF: `refs/tags/v${VERSION}` };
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

	it("refuses a live publish off its release tag (main included, senpi#9326) and outside GitHub Actions", (t) => {
		const { dir, manifestSha256 } = packDir(t);
		const actions = (ref) => ({ GITHUB_ACTIONS: "true", GITHUB_REF: ref });
		for (const env of [actions("refs/heads/topic"), actions("refs/heads/main"), actions("refs/tags/v2026.12.13"), {}]) {
			const { calls, npm, view } = fakes();
			assert.throws(() => publishTarballs({ dir, version: VERSION, manifestSha256, dryRun: false, env, npm, view, log: () => {} }));
			assert.deepEqual(calls, []);
		}
	});
});

it("uses the pack snapshot on the first attempt and refreshes it on a partial rerun (senpi#10065)", (t) => {
	const packed = packDir(t, { tamper: (rows) => rows.map((pkg, i) => ({ ...pkg, published: i === 0 })) });
	const { calls, npm } = fakes();
	const options = { ...packed, version: VERSION, dryRun: false, npm, log: () => {} };
	publishTarballs({ ...options, env: { ...LIVE_ENV, GITHUB_RUN_ATTEMPT: "1" }, view: () => assert.fail("redundant read") });
	assert.deepEqual(calls.map((args) => args.at(-1)), [join(packed.dir, packed.packages[1].tarball)]);
	const reads = [];
	publishTarballs({ ...options, env: { ...LIVE_ENV, GITHUB_RUN_ATTEMPT: "2" }, view: (spec) => { reads.push(spec); return VERSION; } });
	assert.deepEqual(reads, [`@code-yeongyu/senpi@${VERSION}`]);
	assert.equal(calls.length, 1);
});
