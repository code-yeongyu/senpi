#!/usr/bin/env node

// Put the published shell where senpi looks for it beside its executable, or check a tree that holds it:
//   node scripts/stage-bundled-shell.mjs --dest <dir> --targets win32-x64[,win32-arm64] --from-registry | --from-node-modules | --verify
// The files land in <dest>/native/shell/<target>/, and only when they are the bytes native/shell/pin.json records.
// For a target the pin publishes nothing for, staging copies nothing and --verify refuses a tree that holds a shell
// (shippedArchiveMatchesPin and untamperedBuildShips in specs/tla/shell-install.tla.ts).

import { cpSync, existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { assertShellDirectory, verifyPublishedShells } from "./shell-artifact-verify.mjs";
import { readShellTemplate } from "./shell-pack.mjs";
import { isMainScript, readShellPin, SHELL_TARGETS, shellPackageName, targetsOf } from "./shell-pin.mjs";

const MODES = ["from-registry", "from-node-modules", "verify"];
const shellRoot = (dest) => join(dest, "native", "shell");

/** Copy each target's checked package directory (`packageDirs` by target) below `dest`. */
function copyShells({ dest, targets, packageDirs }) {
	for (const target of targets) {
		const staged = join(shellRoot(dest), target);
		rmSync(staged, { recursive: true, force: true });
		for (const file of readShellTemplate(target).files) cpSync(join(packageDirs[target], file), join(staged, file));
		console.log(`staged the bundled shell for ${target} in ${staged}`);
	}
}

function stageFromRegistry({ published, dest, targets }) {
	const dir = mkdtempSync(join(tmpdir(), "stage-bundled-shell-"));
	try {
		copyShells({ dest, targets, packageDirs: verifyPublishedShells({ published, dir }) });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

function stageFromNodeModules({ published, dest, targets }) {
	const { resolve } = createRequire(new URL("../packages/coding-agent/package.json", import.meta.url));
	const packageDirs = Object.fromEntries(targets.map((target) => [target, dirname(resolve(`${shellPackageName(target)}/package.json`))]));
	for (const target of targets) {
		assertShellDirectory({ dir: packageDirs[target], target, commit: published.commit, files: published.artifacts[target].files });
	}
	copyShells({ dest, targets, packageDirs });
}

function verifyStaged({ published, dest, targets }) {
	const root = shellRoot(dest);
	const held = existsSync(root) ? readdirSync(root).sort().join() : "";
	const wanted = [...targets].sort().join();
	if (held !== wanted) throw new Error(`${root} holds ${held || "no shell"}, native/shell/pin.json allows ${wanted || "none"}`);
	for (const target of targets) {
		const dir = join(root, target);
		assertShellDirectory({ dir, target, commit: published.commit, files: published.artifacts[target].files });
		const missing = readShellTemplate(target).files.find((file) => !existsSync(join(dir, file)));
		if (missing) throw new Error(`${target}: missing ${missing}`);
		console.log(`${dir} is the pinned shell ${published.version}`);
	}
}

function main() {
	const { values } = parseArgs({
		options: { dest: { type: "string" }, targets: { type: "string" }, ...Object.fromEntries(MODES.map((mode) => [mode, { type: "boolean" }])) },
	});
	const modes = MODES.filter((mode) => values[mode]);
	if (!values.dest || !values.targets || modes.length !== 1) {
		throw new Error(`usage: node scripts/stage-bundled-shell.mjs --dest <dir> --targets <target>[,<target>] ${MODES.map((mode) => `--${mode}`).join(" | ")}`);
	}
	const asked = values.targets.split(",");
	const unknown = asked.find((target) => !SHELL_TARGETS.includes(target));
	if (unknown !== undefined) throw new Error(`unknown target ${unknown}; the shell is built for ${SHELL_TARGETS.join(", ")}`);
	const { published } = readShellPin();
	const targets = asked.filter((target) => published && targetsOf(published).includes(target));
	const options = { published, dest: values.dest, targets };
	const none = asked.filter((target) => !targets.includes(target));
	if (none.length > 0) console.log(`native/shell/pin.json publishes no shell for ${none.join(", ")} yet: the tree must hold none`);
	if (values.verify) verifyStaged(options);
	else if (targets.length > 0) (values["from-registry"] ? stageFromRegistry : stageFromNodeModules)(options);
}

if (isMainScript(import.meta.url)) {
	try {
		main();
	} catch (error) {
		console.error(`::error::${error.message}`);
		process.exitCode = 1;
	}
}
