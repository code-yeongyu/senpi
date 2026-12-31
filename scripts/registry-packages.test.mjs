import assert from "node:assert/strict";
import test from "node:test";
import {
	independentlyPublishedPackages,
	isUnpublishedForkPackage,
	registryPackageNames,
	registrySourcePackageNames,
	resolveRegistryPackages,
} from "./registry-packages.mjs";
import { SHELL_TARGETS, shellPackageName } from "./shell-pin.mjs";

const completeSources = [...registrySourcePackageNames].map((name) => ({ name }));

test("resolves every registry package source exactly once", () => {
	// The owned-alias content is enumerated by publish-registry-dependencies.test.mjs; this asserts
	// resolution completeness, so it tracks the mapping instead of restating its size.
	assert.equal(resolveRegistryPackages(completeSources).length, registrySourcePackageNames.size);
});

test("rejects a missing registry package source", () => {
	assert.throws(
		() => resolveRegistryPackages(completeSources.slice(1)),
		/Missing registry package sources/,
	);
});

test("rejects a duplicate registry package source", () => {
	assert.throws(
		() => resolveRegistryPackages([...completeSources, completeSources[0]]),
		/Duplicate registry package source/,
	);
});

test("the shell packages are published on their own, outside the lockstep release", () => {
	const names = SHELL_TARGETS.map(shellPackageName);
	assert.deepEqual([...independentlyPublishedPackages], names);
	const lockstep = [...registryPackageNames.values()];
	assert.deepEqual(names.filter((name) => lockstep.includes(name)), []);
	assert.deepEqual(names.filter(isUnpublishedForkPackage), []);
	assert.equal(isUnpublishedForkPackage("@code-yeongyu/senpi-shell-freebsd-x64"), true);
});
