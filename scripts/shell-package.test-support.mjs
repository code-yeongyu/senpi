// A synthetic candidate, shell-prebuild artifacts for it and a checkout that pins it, for the shell packaging tests.

import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describeFile, SHELL_EXECUTABLES, SHELL_TARGETS } from "./shell-pin.mjs";

const root = join(import.meta.dirname, "..");
export const COMMIT = "a".repeat(40);
export const OTHER_COMMIT = "b".repeat(40);
export const candidatePin = {
	upstream: { repo: "can1357/oh-my-pi" },
	overlay: { dir: "native/shell/overlay", sha256: "e".repeat(64) },
	published: null,
	candidate: { commit: COMMIT, tag: "v1", version: "1.2.3" },
};

export function tempDir(t, prefix = "shell-package-") {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

/** Write both arches' artifacts below `dir`; every executable's bytes differ per arch. */
export function writeArtifacts(dir) {
	for (const target of SHELL_TARGETS) {
		const artifact = join(dir, target);
		mkdirSync(join(artifact, "tools"), { recursive: true });
		for (const file of [...SHELL_EXECUTABLES, "LICENSE", "THIRD-PARTY-NOTICES.txt"]) writeFileSync(join(artifact, file), `${target} ${file}`);
		const files = Object.fromEntries(SHELL_EXECUTABLES.map((file) => [file, describeFile(join(artifact, file))]));
		writeFileSync(
			join(artifact, "manifest.json"),
			JSON.stringify({ target, upstream: { commit: COMMIT }, overlaySha256: candidatePin.overlay.sha256, files }),
		);
	}
	return dir;
}

export function editJson(path, change) {
	const value = JSON.parse(readFileSync(path, "utf8"));
	change(value);
	writeFileSync(path, JSON.stringify(value));
}

/** A checkout holding `scripts` (file names), the package templates and `pin`. */
export function writeCheckout(dir, scripts, pin) {
	for (const script of scripts) cpSync(join(root, "scripts", script), join(dir, "scripts", script));
	cpSync(join(root, "native/shell/packages"), join(dir, "native/shell/packages"), { recursive: true });
	writeFileSync(join(dir, "native/shell/pin.json"), JSON.stringify(pin));
	return dir;
}

/** Put an executable node program `name` into `dir`, for a PATH that shadows the real one. */
export function writeFakeCommand(dir, name, source) {
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, name), `#!${process.execPath}\n${source}`);
	chmodSync(join(dir, name), 0o755);
}
