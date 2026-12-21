#!/usr/bin/env node
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";

export const SHELL_FILES = ["bash.exe", "sh.exe", "tools/timeout.exe", "manifest.json", "LICENSE", "THIRD-PARTY-NOTICES.txt"];
export const SHELL_TARGETS = {
	"win32-x64": { packageName: "@code-yeongyu/senpi-shell-win32-x64", cpu: "x64" },
	"win32-arm64": { packageName: "@code-yeongyu/senpi-shell-win32-arm64", cpu: "arm64" },
};

function arg(name, fallback) {
	const index = process.argv.indexOf(`--${name}`);
	return index < 0 ? fallback : process.argv[index + 1];
}

export function packageShellArtifacts({ artifactRoot, out, version = "1.0.0", pack = false }) {
	const digestRows = [];
	for (const [target, info] of Object.entries(SHELL_TARGETS)) {
		const source = join(artifactRoot, target);
		const sourceManifest = join(source, "manifest.json");
		if (!existsSync(sourceManifest)) throw new Error(`${target}: missing manifest.json`);
		const manifest = JSON.parse(readFileSync(sourceManifest, "utf8"));
		if (manifest.target !== target) throw new Error(`${target}: manifest target is ${manifest.target}`);
		const dir = join(out, target);
		mkdirSync(join(dir, "tools"), { recursive: true });
		for (const file of SHELL_FILES) {
			const src = join(source, file);
			if (!existsSync(src)) throw new Error(`${target}: missing ${file}`);
			cpSync(src, join(dir, file));
		}
		const packageJson = {
			name: info.packageName,
			version,
			description: `Bundled Windows shell for senpi (${target})`,
			license: "MIT",
			os: ["win32"],
			cpu: [info.cpu],
			files: ["bash.exe", "sh.exe", "tools", "manifest.json", "LICENSE", "THIRD-PARTY-NOTICES.txt"],
			publishConfig: { access: "public" },
		};
		writeFileSync(join(dir, "package.json"), `${JSON.stringify(packageJson, null, "\t")}\n`);
		for (const file of SHELL_FILES) {
			const path = join(dir, file);
			const stat = statSync(path);
			const sha256 = createHash("sha256").update(readFileSync(path)).digest("hex");
			digestRows.push({ target, file, sha256, size: stat.size });
			if (manifest.files?.[file]?.sha256 && manifest.files[file].sha256 !== sha256) throw new Error(`${target}: ${file} digest differs from manifest`);
			if (manifest.files?.[file]?.size !== undefined && manifest.files[file].size !== stat.size) throw new Error(`${target}: ${file} size differs from manifest`);
		}
	}
	mkdirSync(out, { recursive: true });
	const packages = [];
	if (pack) {
		const packDir = join(out, "tarballs");
		mkdirSync(packDir, { recursive: true });
		for (const target of Object.keys(SHELL_TARGETS)) {
			const result = JSON.parse(execFileSync("npm", ["pack", join(out, target), "--json", "--ignore-scripts", `--pack-destination=${packDir}`], { encoding: "utf8" }))[0];
			const path = join(packDir, result.filename);
			packages.push({ target, file: result.filename, sha256: createHash("sha256").update(readFileSync(path)).digest("hex"), size: statSync(path).size });
		}
	}
	const digestManifest = { version, files: digestRows, packages };
	writeFileSync(join(out, "digests.json"), `${JSON.stringify(digestManifest, null, "\t")}\n`);
	return digestManifest;
}

if (import.meta.main) {
	const result = packageShellArtifacts({ artifactRoot: resolve(arg("artifact-root", "out/shell-artifacts")), out: resolve(arg("out", "out/shell-packages")), version: arg("version", "1.0.0"), pack: process.argv.includes("--pack") });
	console.log(JSON.stringify(result, null, 2));
}
