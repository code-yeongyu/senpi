#!/usr/bin/env node

// Lock both Windows shell packages in package-lock.json on every platform, at the version native/shell/pin.json publishes:
//   node scripts/generate-senpi-shell-platform-lock.mjs [--check]
// npm leaves out an optional package whose os or cpu is not the resolving machine's, and `npm ci` installs only what the
// lock names. While the pin publishes nothing, the lock must name neither package.

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { detectJsonIndent, registryMetadataError, serializeLockfile } from "./install-lock-utils.mjs";
import { resolveOptionalRegistryPackage } from "./publish-lock-optional-registry.mjs";
import { readShellTemplate } from "./shell-pack.mjs";
import { assertShellDependencies, isMainScript, readShellPin, SHELL_TARGETS, shellPackageName, targetsOf } from "./shell-pin.mjs";

const lockPath = join(import.meta.dirname, "..", "package-lock.json");
const entryPath = (target) => `node_modules/${shellPackageName(target)}`;

function lockError(lock, target, published) {
	const path = entryPath(target);
	const entry = lock.packages[path];
	if (!published || !targetsOf(published).includes(target)) return entry && `${path} is locked, but native/shell/pin.json publishes no shell for ${target}`;
	if (!entry) return `${path} is missing`;
	if (entry.version !== published.version) return `${path} is locked at ${entry.version}, the pin publishes ${published.version}`;
	const { os, cpu, libc } = readShellTemplate(target);
	if (entry.optional !== true || !isDeepStrictEqual([entry.os, entry.cpu, entry.libc], [os, cpu, libc])) return `${path} is not an optional ${target} package`;
	return registryMetadataError(path, entry);
}

/** Bring `lock`'s shell entries to what `published` names. Returns the targets it changed. */
export async function lockShellPackages(lock, published, options = {}) {
	const stale = SHELL_TARGETS.filter((target) => lockError(lock, target, published));
	for (const target of stale) {
		if (published && targetsOf(published).includes(target)) lock.packages[entryPath(target)] = await resolveOptionalRegistryPackage(shellPackageName(target), published.version, options);
		else delete lock.packages[entryPath(target)];
	}
	return stale;
}

export function checkShellLock(lock, published) {
	assertShellDependencies(lock.packages["packages/coding-agent"], published, "package-lock.json packages/coding-agent");
	const errors = SHELL_TARGETS.map((target) => lockError(lock, target, published)).filter(Boolean);
	if (errors.length > 0) throw new Error(`package-lock.json: ${errors.join("; ")}`);
}

async function main(check) {
	const { published } = readShellPin();
	const source = readFileSync(lockPath, "utf8");
	const lock = JSON.parse(source);
	const changed = check ? [] : await lockShellPackages(lock, published);
	checkShellLock(lock, published);
	if (changed.length > 0) writeFileSync(lockPath, serializeLockfile(lock, detectJsonIndent(source)));
	console.log(published ? `The shell packages for ${targetsOf(published).join(", ")} are locked at ${published.version}.` : "native/shell/pin.json publishes no shell yet: the lock names none.");
}

if (isMainScript(import.meta.url)) {
	main(process.argv.includes("--check")).catch((error) => {
		console.error(error.message);
		process.exitCode = 1;
	});
}
