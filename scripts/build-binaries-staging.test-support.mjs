// A checkout with every file the staging and archive steps of build-binaries.sh read, and a way to run those steps.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";

export const releaseDriver = readFileSync(resolve("scripts/build-binaries.sh"), "utf8");
const posix = (path) => path.replaceAll("\\", "/");

/** Write the release inputs of `platform` below `root`; returns the writer for more files. */
export function writeReleaseInputs(root, platform) {
	const host = platform.replace("windows-", "win32-");
	const file = (path, content) => {
		mkdirSync(join(root, path, ".."), { recursive: true });
		writeFileSync(join(root, path), content);
	};
	file("packages/coding-agent/package.json", JSON.stringify({ name: "release-fixture", version: "1.0.0" }));
	for (const path of [
		"packages/coding-agent/README.md", "packages/coding-agent/CHANGELOG.md",
		"packages/coding-agent/dist/modes/interactive/theme/theme.json",
		"packages/coding-agent/dist/modes/interactive/assets/icon.png",
		"packages/coding-agent/dist/core/export-html/template.html",
		"packages/coding-agent/dist/core/extensions/builtin/imagegen/skill/SKILL.md",
		"packages/coding-agent/docs/doc.md", "packages/coding-agent/examples/example.js",
		"node_modules/@silvia-odwyer/photon-node/photon_rs_bg.wasm",
		`packages/tui/native/${host.split("-")[0]}/prebuilds/${host}/helper`,
	]) {
		file(path, "fixture");
	}
	file("packages/senpi-codemode/package.json", JSON.stringify({
		name: "@code-yeongyu/senpi-codemode", files: ["index.js"], dependencies: { payload: "1.0.0" },
	}));
	file("packages/senpi-codemode/index.js", "module.exports = require('payload');");
	file("node_modules/payload/package.json", JSON.stringify({ name: "payload", version: "1.0.0" }));
	file("node_modules/payload/index.js", "module.exports = 'loaded payload';");
	const esbuild = dirname(createRequire(import.meta.url).resolve("esbuild/package.json"));
	symlinkSync(esbuild, join(root, "node_modules/esbuild"), "junction");
	for (const script of ["copy-codemode-sidecar.mjs", "prepare-codemode-judge.mjs", "copy-native-pty-prebuilds.mjs", "native-prebuild-key.mjs", "native-prebuild-targets.json", "stage-bundled-shell.mjs", "shell-artifact-verify.mjs", "shell-pack.mjs", "shell-pin.mjs", "npm-pack-json.mjs"]) {
		file(`scripts/${script}`, readFileSync(resolve("scripts", script)));
	}
	file("native/shell/pin.json", JSON.stringify({ published: null }));
	// The copier's real inputs from the checkout: the loader's table and the table it spreads in (senpi#7657).
	for (const input of ["loader.ts", "senpi-subpath-modules.ts"]) {
		const path = `packages/coding-agent/src/core/extensions/${input}`;
		file(path, readFileSync(resolve(path), "utf8"));
	}
	mkdirSync(join(root, "release", platform), { recursive: true });
	return file;
}

/** Run build-binaries.sh from its staging step to the line that starts with `until` (its end by default) for one platform. */
export function runReleaseDriver(root, { platform, until, artifacts = "", env = {} }) {
	const start = releaseDriver.indexOf("# Copy shared files");
	const end = until === undefined ? releaseDriver.length : releaseDriver.indexOf(until);
	assert.ok(start !== -1 && end > start, "build-binaries.sh staging markers moved");
	const result = spawnSync("bash", [
		"-c", `set -euo pipefail\nREPO_ROOT="$1"\nOUTPUT_DIR="$1/release"\nNATIVE_PREBUILDS="$2"\nPLATFORMS=("$3")\n${releaseDriver.slice(start, end)}`,
		"staging", posix(root), posix(artifacts), platform,
	], { cwd: join(root, "packages/coding-agent"), encoding: "utf8", env: { ...process.env, SENPI_SIDECAR_EXCLUDE: "", ...env } });
	assert.equal(result.error, undefined, `bash is required to run the release staging block: ${result.error?.message}`);
	return result;
}
