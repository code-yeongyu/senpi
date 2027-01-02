#!/usr/bin/env node

// What npm, bun and pnpm do with the published shell packages on Windows (senpi#9101):
//   node scripts/shell-install-matrix.mjs --pack <dir>                     on Linux, after a build
//   node scripts/shell-install-matrix.mjs --packed <dir> [--logs <dir>]    on Windows, with <dir> copied there
// --pack packs senpi as a release does and downloads both shell packages; the npm scripts it calls start npm by name,
// which Windows cannot. --packed prints one LOCATOR line per install of senpi and one UPGRADE line per package manager
// that replaced a shell package while one of its shells ran, and exits 1 when a row fails. startShell to retry in
// specs/tla/shell-install.tla.ts is measureUpgrade.

import { execFileSync, spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
	listWindowsProcessRowsSync,
	windowsTreeKillArgs,
	windowsTreeKillPlan,
} from "../packages/agent/src/harness/env/windows-process-tree.ts";
import { registryPackageNames } from "./registry-packages.mjs";
import { assertShellDirectory, verifyPublishedShells } from "./shell-artifact-verify.mjs";
import { restampShell } from "./shell-pack.mjs";
import { isMainScript, readShellPin, shellPackageName } from "./shell-pin.mjs";

const SENPI = "@code-yeongyu/senpi";
const INSTALL = {
	npm: ["install", "--ignore-scripts", "--no-audit", "--no-fund"],
	bun: ["install", "--ignore-scripts"],
	// pnpm freezes the lockfile in CI, which refuses the upgrade.
	pnpm: ["install", "--ignore-scripts", "--no-frozen-lockfile"],
};
const PROCESS_TIMEOUT_MS = 60_000;
const PACKED_REGISTRY = fileURLToPath(new URL("packed-registry.mjs", import.meta.url));

/** An upgrade is fine when it installs, or when it fails, leaves the running shell alone and installs once that shell ended. */
export const upgradePasses = ({ exit, oldAlive, retryAfterExit }) => exit === 0 || (oldAlive && retryAfterExit === 0);

export const upgradeLine = ({ pm, arch, exit, oldAlive, retryAfterExit }) =>
	`UPGRADE pm=${pm} arch=${arch} exit=${exit} old_alive=${oldAlive} retry_after_exit=${retryAfterExit}`;

/** Install the next version beside a running shell. `startShell` returns `{isAlive, end}` once that shell runs a child. */
export function measureUpgrade({ startShell, installNext }) {
	const shell = startShell();
	try {
		const exit = installNext();
		const oldAlive = shell.isAlive();
		if (exit === 0 || !oldAlive) return { exit, oldAlive, retryAfterExit: "n/a" };
		shell.end();
		return { exit, oldAlive, retryAfterExit: installNext() };
	} finally {
		shell.end();
	}
}

/** Write the package.json (and pnpm settings) of a project that depends on `dependencies`, with `overrides` for theirs. */
export function writeConsumer({ dir, pm, dependencies, overrides = {} }) {
	mkdirSync(dir, { recursive: true });
	const manifest = { private: true, dependencies, ...(pm === "pnpm" ? {} : { overrides }) };
	writeFileSync(join(dir, "package.json"), JSON.stringify(manifest));
	// JSON is YAML. A shell published today is younger than any release-age gate.
	if (pm === "pnpm") writeFileSync(join(dir, "pnpm-workspace.yaml"), JSON.stringify({ overrides, minimumReleaseAge: 0 }));
}

/**
 * Run one install in `dir`, keep what the installer said in `logs`, and return its exit code. With `packed`, the packages
 * of senpi's scope come from that directory alone.
 */
function runInstall({ pm, dir, logs, label, flags = [], packed }) {
	const args = [...INSTALL[pm], ...flags];
	const { status, stdout, stderr, error } =
		packed === undefined
			? spawnSync(pm, args, { cwd: dir, encoding: "utf8", shell: process.platform === "win32" })
			: spawnSync(process.execPath, [PACKED_REGISTRY, packed, pm, ...args], { cwd: dir, encoding: "utf8" });
	if (error) throw error;
	writeFileSync(join(logs, `${label}.log`), `$ ${pm} ${args.join(" ")}\nexit ${status}\n${stdout}${stderr}`);
	return status;
}

/** The dependencies and overrides that make a consumer install every packed senpi package from `packed`. */
export function packedSenpi({ packed, dir }) {
	const { packages } = JSON.parse(readFileSync(join(packed, "manifest.json"), "utf8"));
	const spec = (name) => `file:${relative(dir, join(packed, packages.find((pkg) => pkg.name === name).tarball)).replaceAll("\\", "/")}`;
	const overrides = [...registryPackageNames].filter(([source]) => source !== SENPI).map(([source, name]) => [source, spec(name)]);
	return { dependencies: { [SENPI]: spec(SENPI) }, overrides: Object.fromEntries(overrides) };
}

/**
 * Ask the senpi installed in `dir` for its shells. Git Bash is looked up below `programFiles`, which the script sets
 * itself: on Windows, one passed in `env` did not reach the child, which saw the machine's own.
 */
function askLocator({ dir, programFiles }) {
	const script = join(dir, "locate.mjs");
	writeFileSync(
		script,
		`import { getShellConfig, locateBundledWindowsShell } from "${SENPI}";
process.env.ProgramFiles = ${JSON.stringify(programFiles)};
const { kind, bash } = await locateBundledWindowsShell();
console.log(JSON.stringify({ arch: process.arch, kind, bash, shell: (await getShellConfig()).shell }));
`,
	);
	const env = { ...process.env };
	for (const name of ["SENPI_WINDOWS_SHELL", "SENPI_GIT_BASH_PATH"]) delete env[name];
	return JSON.parse(execFileSync(process.execPath, [script], { cwd: dir, env, encoding: "utf8" }));
}

function locatorRow({ pm, omit, root, packed, logs }) {
	const label = `${pm}${omit ? "-omit" : ""}`;
	const dir = join(root, `senpi-${label}`);
	const { dependencies, overrides } = packedSenpi({ packed, dir });
	// bun does not apply the overrides to senpi's own packages, so it gets them from a registry of the packed files.
	const own = pm === "bun" ? { packed } : {};
	writeConsumer({ dir, pm, dependencies, ...(pm === "bun" ? {} : { overrides }) });
	const exit = runInstall({ pm, dir, logs, label: `install-${label}`, flags: omit ? ["--omit=optional"] : [], ...own });
	if (exit !== 0) throw new Error(`${label}: installing senpi exited ${exit}`);
	const programFiles = join(root, "program-files");
	const gitBash = join(programFiles, "Git", "bin", "bash.exe");
	mkdirSync(join(gitBash, ".."), { recursive: true });
	writeFileSync(gitBash, "");
	const { arch, kind, bash, shell } = askLocator({ dir, programFiles });
	console.log(`LOCATOR pm=${label} arch=${arch} kind=${kind} bash=${bash ?? "n/a"} shell=${shell}`);
	const wanted = omit ? "missing" : "found";
	if (kind !== wanted) throw new Error(`${label}: the locator says ${kind}, expected ${wanted}`);
	if (!omit && relative(realpathSync(dir), realpathSync(bash)).startsWith("..")) throw new Error(`${label}: ${bash} is outside ${dir}`);
	if (shell !== gitBash) throw new Error(`${label}: an installed Git Bash no longer wins; got ${shell}`);
}

/** Wait until the process listing satisfies `done`. Each listing takes its own time, so the loop does not spin. */
function waitForProcesses(what, done) {
	const deadline = Date.now() + PROCESS_TIMEOUT_MS;
	while (Date.now() < deadline) {
		const rows = listWindowsProcessRowsSync(PROCESS_TIMEOUT_MS);
		if (rows && done(rows)) return rows;
	}
	throw new Error(`no process listing in ${PROCESS_TIMEOUT_MS} ms showed ${what}`);
}

function startWindowsShell(bash) {
	const { pid } = spawn(bash, ["-c", "ping -n 120 127.0.0.1"], { stdio: "ignore", windowsHide: true });
	const isShell = (row) => row.pid === pid;
	const running = (rows) => {
		const tree = new Set(windowsTreeKillPlan(rows, pid, process.pid).kill);
		return rows.some((row) => tree.has(row.pid) && row.name.toLowerCase() === "ping.exe");
	};
	waitForProcesses(`ping.exe below ${bash}`, running);
	return {
		isAlive: () => waitForProcesses("any process", () => true).some(isShell),
		end() {
			const args = windowsTreeKillArgs(pid, waitForProcesses("any process", () => true));
			if (args.length > 0) spawnSync("taskkill", args, { windowsHide: true });
			waitForProcesses(`the end of ${bash}`, (rows) => !rows.some(isShell));
		},
	};
}

/** Install `tarball` in `dir`. An exit code of 0 counts only when that version and the pinned bytes are there. */
export function installShell({ pm, dir, name, target, tarball, version, published, logs, label }) {
	writeConsumer({ dir, pm, dependencies: { [name]: `file:${relative(dir, tarball).replaceAll("\\", "/")}` } });
	const exit = runInstall({ pm, dir, logs, label });
	if (exit !== 0) return exit;
	const installed = join(dir, "node_modules", name);
	const actual = JSON.parse(readFileSync(join(installed, "package.json"), "utf8")).version;
	if (actual !== version) throw new Error(`${label}: ${pm} exited 0 but left ${name}@${actual}, expected ${version}`);
	assertShellDirectory({ dir: installed, target, commit: published.commit, files: published.artifacts[target].files });
	return exit;
}

function upgradeRow({ pm, root, target, published, tarball, next, logs }) {
	const shared = { pm, dir: join(root, `shell-${pm}`), name: shellPackageName(target), target, published, logs };
	const exit = installShell({ ...shared, tarball, version: published.version, label: `upgrade-${pm}-before` });
	if (exit !== 0) throw new Error(`${pm}: installing the published shell exited ${exit}`);
	let attempt = 0;
	const row = measureUpgrade({
		startShell: () => startWindowsShell(join(realpathSync(join(shared.dir, "node_modules", shared.name)), "bash.exe")),
		installNext: () => installShell({ ...shared, ...next, label: `upgrade-${pm}-attempt-${++attempt}` }),
	});
	console.log(upgradeLine({ pm, arch: process.arch, ...row }));
	if (!upgradePasses(row)) throw new Error(`${pm}: the upgrade failed, and ending the old shell does not explain it`);
}

/** The architecture of the machine; an emulated process reads its own from its environment. */
function machineArch() {
	const key = "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment";
	const answer = execFileSync("reg.exe", ["query", key, "/v", "PROCESSOR_ARCHITECTURE"], { encoding: "utf8" });
	return /\bARM64\b/i.test(answer) ? "arm64" : "x64";
}

function runMatrix({ published, packed, logs }) {
	const machine = machineArch();
	console.log(`process.arch=${process.arch} machine=${machine}`);
	if (process.arch !== machine) throw new Error(`this Node.js is ${process.arch} on an ${machine} machine; the locator follows the process`);
	const target = `win32-${process.arch}`;
	mkdirSync(logs, { recursive: true });
	const root = mkdtempSync(join(tmpdir(), "shell-install-matrix-"));
	const failures = [];
	const row = (run) => {
		try {
			run();
		} catch (error) {
			failures.push(error.message);
		}
	};
	try {
		// One copy beside the projects: a file: path cannot cross Windows drives.
		const local = join(root, "packed");
		cpSync(packed, local, { recursive: true });
		for (const pm of Object.keys(INSTALL)) row(() => locatorRow({ pm, root, packed: local, logs }));
		row(() => locatorRow({ pm: "npm", omit: true, root, packed: local, logs }));
		const file = readdirSync(join(local, "shells")).find((name) => name.endsWith(`senpi-shell-${target}-${published.version}.tgz`));
		if (!file) throw new Error(`${packed} holds no ${target} shell ${published.version}`);
		const tarball = join(local, "shells", file);
		const [major, minor, patch] = published.version.split(".").map(Number);
		const version = `${major}.${minor}.${patch + 1}`;
		const next = { tarball: restampShell({ tarball, version }), version };
		for (const pm of Object.keys(INSTALL)) row(() => upgradeRow({ pm, root, target, published, tarball, next, logs }));
	} finally {
		rmSync(root, { recursive: true, force: true, maxRetries: 5 });
	}
	if (failures.length > 0) throw new Error(failures.join("\n::error::"));
}

function pack({ published, dir }) {
	const publish = fileURLToPath(new URL("publish.mjs", import.meta.url));
	execFileSync(process.execPath, [publish, `--pack-dir=${dir}`], { cwd: join(publish, "../.."), stdio: "inherit" });
	verifyPublishedShells({ published, dir: join(dir, "shells") });
}

function main() {
	const { values } = parseArgs({ options: { pack: { type: "string" }, packed: { type: "string" }, logs: { type: "string" } } });
	if (!values.pack === !values.packed) throw new Error("usage: node scripts/shell-install-matrix.mjs --pack <dir> | --packed <dir> [--logs <dir>]");
	// The shell that the packed senpi names, when that comes from another commit than this script.
	const published = process.env.SHELL_PUBLISHED ? JSON.parse(process.env.SHELL_PUBLISHED) : readShellPin().published;
	if (!published) return console.log("native/shell/pin.json publishes no shell yet: no install to measure");
	if (values.pack) return pack({ published, dir: resolve(values.pack) });
	if (process.platform !== "win32") throw new Error("--packed measures Windows installs; run it on Windows");
	if (!existsSync(values.packed)) throw new Error(`${values.packed} does not exist`);
	runMatrix({ published, packed: resolve(values.packed), logs: resolve(values.logs ?? "shell-install-logs") });
}

if (isMainScript(import.meta.url)) {
	try {
		main();
	} catch (error) {
		console.error(`::error::${error.message}`);
		process.exitCode = 1;
	}
}
