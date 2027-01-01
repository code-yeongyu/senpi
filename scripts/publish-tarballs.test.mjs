import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { publishTarballs } from "./publish-tarballs.mjs";
import { registryPackageNames } from "./registry-packages.mjs";

const names = [...registryPackageNames.values()];
const VERSION = "2026.12.14";
// senpi#9326: a live publish runs on its release tag, so npm provenance records the tag commit as gitCommit.
const LIVE_ENV = { GITHUB_ACTIONS: "true", GITHUB_REF: `refs/tags/v${VERSION}` };
const sha = (text) => createHash("sha256").update(text).digest("hex");

// A pack-dir as `publish.mjs --pack-dir` writes it: the lockstep tarballs and their manifest, in publish order.
function packDir(t, { tamper, changeLast = {} } = {}) {
	const dir = mkdtempSync(join(tmpdir(), "publish-tarballs-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	mkdirSync(join(dir, "package"));
	const packages = names.map((name, index) => {
		const tarball = `pkg-${index}-${VERSION}.tgz`;
		const manifest = { name, version: VERSION, publishConfig: { access: "public" }, ...(index === names.length - 1 && changeLast) };
		writeFileSync(join(dir, "package/package.json"), JSON.stringify(manifest));
		execFileSync("tar", ["-czf", tarball, "package/package.json"], { cwd: dir });
		const bytes = readFileSync(join(dir, tarball));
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
		const { calls, npm, view } = fakes(new Set(names.slice(0, -1).map(name => `${name}@${VERSION}`)));
		const outcomes = publishTarballs({ dir, version: VERSION, manifestSha256, dryRun: false, env: LIVE_ENV, npm, view, log: () => {} });
		assert.deepEqual(outcomes, names.map(name => [`${name}@${VERSION}`, name === names.at(-1) ? "published" : "already-published"]));
		assert.deepEqual(calls, [["publish", "--access", "public", "--tag", "latest", "--provenance", "--ignore-scripts", join(dir, `pkg-${names.length - 1}-${VERSION}.tgz`)]]);
	});

	it("dry-runs every tarball without provenance", (t) => {
		const { dir, manifestSha256 } = packDir(t);
		const { calls, npm, view } = fakes();
		publishTarballs({ dir, version: VERSION, manifestSha256, dryRun: true, env: { GITHUB_ACTIONS: "true", GITHUB_REF: "refs/heads/topic" }, npm, view, log: () => {} });
		assert.equal(calls.length, names.length);
		for (const call of calls) assert.deepEqual(call.slice(0, 2), ["publish", "--dry-run"]);
		assert.ok(calls.every((call) => !call.includes("--provenance")));
	});

	it("reads a duplicate-version conflict whose version is visible as already published", (t) => {
		const { dir, manifestSha256 } = packDir(t);
		const { npm, view } = fakes(new Set(), { conflictOn: `pkg-${names.length - 1}-${VERSION}.tgz` });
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

// senpi#10065: the last package must pass before the first upload, even with valid checksums.
for (const [label, mutation, reason] of [
	["another name", { changeLast: { name: names[0] } }, /name/],
	["another version", { changeLast: { version: "0.0.1" } }, /version/],
	["a missing package", { tamper: rows => rows.slice(1) }, /missing/i],
	["an extra package", { tamper: rows => [...rows, { ...rows[0], name: "@example/extra" }] }, /unexpected/i],
	["a duplicate", { tamper: rows => [...rows, rows[0]] }, /duplicate/i],
	["a publishConfig override", { changeLast: { publishConfig: { access: "public", tag: "other" } } }, /publishConfig/],
]) {
	it(`rejects ${label} before any upload`, (t) => {
		const fake = fakes();
		assert.throws(() => publishTarballs({ ...packDir(t, mutation), ...fake, version: VERSION, env: LIVE_ENV }), reason);
		assert.deepEqual(fake.calls, []);
	});
}

it("requires every registry name before the first upload", (t) => {
	const fake = fakes();
	const view = (spec) => spec === names.at(-1) ? null : fake.view(spec);
	assert.throws(() => publishTarballs({ ...packDir(t), ...fake, view, version: VERSION, env: LIVE_ENV }), /does not know/);
	assert.deepEqual(fake.calls, []);
});

it("checks the exact set, uses fresh registry state on every attempt and reports all packed digests", (t) => {
	const packed = packDir(t, { tamper: (rows) => rows.map((pkg, i) => ({ ...pkg, published: i === 0 })) });
	for (const attempt of ["1", "2"]) {
		const events = [];
		const env = { ...LIVE_ENV, GITHUB_RUN_ATTEMPT: attempt, GITHUB_OUTPUT: join(packed.dir, "output-" + attempt) };
		const view = (spec) => {
			events.push(spec);
			return spec === `${names[0]}@${VERSION}` ? null : VERSION;
		};
		publishTarballs({ ...packed, version: VERSION, dryRun: false, env, view, npm: args => events.push(args.at(-1)), log: () => {} });
		const versions = names.map(name => `${name}@${VERSION}`);
		assert.deepEqual(events, [...names, versions[0], join(packed.dir, packed.packages[0].tarball), ...versions.slice(1)]);
		const expected = Object.fromEntries(packed.packages.map(({ name, tarball }) =>
			[name, "sha512-" + createHash("sha512").update(readFileSync(join(packed.dir, tarball))).digest("base64")]));
		assert.equal(readFileSync(env.GITHUB_OUTPUT, "utf8"), `integrities=${JSON.stringify(expected)}\n`);
	}
});
