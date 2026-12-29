import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import test from "node:test";
import { checkShellLock, lockShellPackages } from "./generate-senpi-shell-platform-lock.mjs";
import { shellDependencies, shellPackageName, targetsOf } from "./shell-pin.mjs";

const published = { version: "1.2.3" };
const entry = (target) => `node_modules/${shellPackageName(target)}`;
const lockFor = (record) => ({ packages: { "packages/coding-agent": { optionalDependencies: shellDependencies(record) } } });

/** What the npm registry answers for one version of a shell package. */
const fetchPackage = async (name, version) => ({
	name, version, license: "MIT", os: ["win32"], cpu: [name.slice(name.lastIndexOf("-") + 1)],
	dist: { tarball: `https://registry.npmjs.org/${name}/-/${version}.tgz`, integrity: `sha512-${name}` },
});

test("the committed lock names exactly the shell packages the pin publishes", () => {
	const result = spawnSync(process.execPath, [join(import.meta.dirname, "generate-senpi-shell-platform-lock.mjs"), "--check"], { encoding: "utf8" });
	assert.equal(result.status, 0, result.stderr);
});

test("locks both packages for every platform at the published version, and touches a correct lock no more", async () => {
	const lock = lockFor(published);
	assert.throws(() => checkShellLock(lock, published), /senpi-shell-win32-x64 is missing; .*senpi-shell-win32-arm64 is missing/);
	assert.deepEqual(await lockShellPackages(lock, published, { fetchPackage }), targetsOf(published));
	checkShellLock(lock, published);
	assert.deepEqual(lock.packages[entry("win32-arm64")], {
		version: "1.2.3",
		resolved: "https://registry.npmjs.org/@code-yeongyu/senpi-shell-win32-arm64/-/1.2.3.tgz",
		integrity: "sha512-@code-yeongyu/senpi-shell-win32-arm64",
		license: "MIT", os: ["win32"], cpu: ["arm64"], optional: true,
	});
	const unreachable = async () => assert.fail("a correct lock needs no registry");
	assert.deepEqual(await lockShellPackages(lock, published, { fetchPackage: unreachable }), []);
});

test("--check refuses each lock that would install another shell or none", async () => {
	const x64 = entry("win32-x64");
	const cases = [
		["another version", (lock) => (lock.packages[x64].version = "1.2.2"), /locked at 1\.2\.2, the pin publishes 1\.2\.3/],
		["a required package", (lock) => delete lock.packages[x64].optional, /not an optional win32-x64 package/],
		["every operating system", (lock) => delete lock.packages[x64].os, /not an optional win32-x64 package/],
		["no integrity", (lock) => delete lock.packages[x64].integrity, /missing integrity/],
		["another declared version", (lock) => (lock.packages["packages/coding-agent"].optionalDependencies[shellPackageName("win32-x64")] = "1.2.2"), /is 1\.2\.2, native\/shell\/pin\.json publishes 1\.2\.3/],
	];
	for (const [name, change, message] of cases) {
		const lock = lockFor(published);
		await lockShellPackages(lock, published, { fetchPackage });
		change(lock);
		assert.throws(() => checkShellLock(lock, published), message, name);
	}
});

test("a rollback to no published shell removes both entries", async () => {
	const lock = lockFor(published);
	await lockShellPackages(lock, published, { fetchPackage });
	lock.packages["packages/coding-agent"].optionalDependencies = {};
	assert.throws(() => checkShellLock(lock, null), /is locked, but native\/shell\/pin\.json publishes no shell/);
	await lockShellPackages(lock, null);
	checkShellLock(lock, null);
	assert.deepEqual(Object.keys(lock.packages), ["packages/coding-agent"]);
});
