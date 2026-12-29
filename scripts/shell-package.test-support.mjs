// A synthetic candidate, shell-prebuild artifacts for it and a checkout that pins it, for the shell packaging tests.

import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { packShells } from "./shell-pack.mjs";
import { describeFile, shellExecutables, targetsOf } from "./shell-pin.mjs";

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

/** Write the artifacts of `pin`'s candidate below `dir`. An executable holds `programs[file]`, or bytes that differ per arch. */
export function writeArtifacts(dir, programs = {}, pin = candidatePin) {
	for (const target of targetsOf(pin.candidate)) {
		const artifact = join(dir, target);
		mkdirSync(join(artifact, "tools"), { recursive: true });
		for (const file of [...shellExecutables(target), "LICENSE", "THIRD-PARTY-NOTICES.txt"]) {
			writeFileSync(join(artifact, file), programs[file] ?? `${target} ${file}`, { mode: 0o755 });
		}
		const files = Object.fromEntries(shellExecutables(target).map((file) => [file, describeFile(join(artifact, file))]));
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

/** Pack `artifacts` (fixture ones by default); returns the pin's `published` record for them and the tarball npm serves per package name. */
export function publish(t, artifacts = writeArtifacts(join(tempDir(t), "artifacts")), pin = candidatePin) {
	const rows = packShells({ artifacts, out: join(tempDir(t), "npm"), pin });
	return {
		published: { ...candidatePin.candidate, artifacts: Object.fromEntries(rows.map(({ arch, files }) => [arch, { files }])) },
		tarballs: Object.fromEntries(rows.map(({ name, tarball }) => [name, tarball])),
	};
}

/** Replace the served tarball of `target` with one whose package directory was changed. */
export function tamper(t, tarballs, target, change) {
	const dir = tempDir(t);
	const name = `@code-yeongyu/senpi-shell-${target}`;
	execFileSync("tar", ["-xzf", tarballs[name], "-C", dir]);
	change(join(dir, "package"));
	execFileSync("tar", ["-czf", tarballs[name], "-C", dir, "package"]);
}

/** A PATH whose npm serves `tarballs` as version 1.2.3, without provenance for a name that contains `unattested`. */
export function npmServing({ dir, tarballs, unattested = "none" }) {
	writeFakeCommand(join(dir, "bin"), "npm", `
const { basename, join } = require("node:path");
const [command, spec, ...rest] = process.argv.slice(2);
const at = spec.lastIndexOf("@");
const tarball = ${JSON.stringify(tarballs)}[spec.slice(0, at)];
if (spec.slice(at + 1) !== "1.2.3" || !tarball) { console.error("npm error code E404"); process.exit(1); }
if (command === "view") { if (!spec.includes("${unattested}")) console.log("{}"); process.exit(0); }
require("node:fs").copyFileSync(tarball, join(rest[rest.indexOf("--pack-destination") + 1], basename(tarball)));
console.log(JSON.stringify([{ filename: basename(tarball) }]));
`);
	return `${join(dir, "bin")}${delimiter}${process.env.PATH}`;
}
