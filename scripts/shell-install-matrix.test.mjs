import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import test from "node:test";
import { parse } from "yaml";
import { installShell, measureUpgrade, packedSenpi, upgradeLine, upgradePasses, writeConsumer } from "./shell-install-matrix.mjs";
import { restampShell } from "./shell-pack.mjs";
import { candidatePin, publish, tempDir, writeCheckout, writeFakeCommand } from "./shell-package.test-support.mjs";

const SCRIPTS = ["shell-install-matrix.mjs", "registry-packages.mjs", "shell-artifact-verify.mjs", "shell-pack.mjs", "shell-pin.mjs", "npm-pack-json.mjs"];
const PROCESS_TREE = "packages/agent/src/harness/env/windows-process-tree.ts";

/** Measure one upgrade where the installer exits with `exits` in turn and `kills` says whether the first one ends the shell. */
function upgrade({ exits, kills = false }) {
	const events = [];
	let alive = true;
	const row = measureUpgrade({
		startShell() {
			events.push("start");
			return {
				isAlive: () => alive,
				end() {
					if (alive) events.push("end");
					alive = false;
				},
			};
		},
		installNext() {
			events.push(alive ? "install beside the shell" : "install alone");
			if (kills) alive = false;
			return exits.shift();
		},
	});
	assert.equal(alive, false, "no row leaves its shell running");
	return { row, events, passes: upgradePasses(row) };
}

test("an upgrade passes when it installs, or when ending the shell it could not replace is enough", () => {
	assert.deepEqual(upgrade({ exits: [0] }), {
		row: { exit: 0, oldAlive: true, retryAfterExit: "n/a" }, events: ["start", "install beside the shell", "end"], passes: true,
	});
	assert.deepEqual(upgrade({ exits: [1, 0] }), {
		row: { exit: 1, oldAlive: true, retryAfterExit: 0 }, events: ["start", "install beside the shell", "end", "install alone"], passes: true,
	});
});

test("a failed upgrade that ended the shell fails without a retry, and so does one whose retry fails", () => {
	assert.deepEqual(upgrade({ exits: [1], kills: true }), {
		row: { exit: 1, oldAlive: false, retryAfterExit: "n/a" }, events: ["start", "install beside the shell"], passes: false,
	});
	assert.deepEqual(upgrade({ exits: [1, 1] }).passes, false);
	assert.equal(upgradePasses({ exit: 1, oldAlive: false, retryAfterExit: 0 }), false, "a dead shell and a failed install never pass");
});

test("the shell is ended when an install throws", () => {
	let ended = false;
	const startShell = () => ({ isAlive: () => true, end: () => (ended = true) });
	assert.throws(() => measureUpgrade({ startShell, installNext: () => assert.fail("spawn failed") }), /spawn failed/);
	assert.equal(ended, true);
});

test("prints the row the documentation todo reads", () => {
	assert.equal(upgradeLine({ pm: "bun", arch: "arm64", exit: 1, oldAlive: true, retryAfterExit: 0 }), "UPGRADE pm=bun arch=arm64 exit=1 old_alive=true retry_after_exit=0");
});

test("exit code 0 counts only when the asked version and the pinned bytes are installed", (t) => {
	const { published, tarballs } = publish(t);
	const name = "@code-yeongyu/senpi-shell-win32-x64";
	const next = { tarball: restampShell({ tarball: tarballs[name], version: "1.2.4", env: {} }), version: "1.2.4" };
	const root = tempDir(t);
	const logs = join(root, "logs");
	mkdirSync(logs);
	// An installer that unpacks the tarball package.json names, then does what FAKE_PM says.
	writeFakeCommand(join(root, "bin"), "bun", `
const { mkdirSync, readFileSync, writeFileSync } = require("node:fs");
const [[name, spec]] = Object.entries(JSON.parse(readFileSync("package.json", "utf8")).dependencies);
if (process.env.FAKE_PM === "refuses") { console.error("EBUSY: bash.exe"); process.exit(7); }
if (process.env.FAKE_PM === "keeps") process.exit(0);
const dir = "node_modules/" + name;
mkdirSync(dir, { recursive: true });
require("node:child_process").execFileSync("tar", ["-xzf", spec.slice("file:".length), "-C", dir, "--strip-components=1"]);
if (process.env.FAKE_PM === "tears") writeFileSync(dir + "/bash.exe", "half");
`);
	const saved = { PATH: process.env.PATH, FAKE_PM: process.env.FAKE_PM };
	t.after(() => {
		process.env.PATH = saved.PATH;
		delete process.env.FAKE_PM;
	});
	process.env.PATH = `${join(root, "bin")}${delimiter}${saved.PATH}`;
	const install = (behaviour, wanted) => {
		process.env.FAKE_PM = behaviour;
		return installShell({ pm: "bun", dir: join(root, "project"), name, target: "win32-x64", published, logs, label: behaviour, ...wanted });
	};
	assert.equal(install("installs", { tarball: tarballs[name], version: "1.2.3" }), 0);
	assert.equal(install("refuses", next), 7);
	assert.match(readFileSync(join(logs, "refuses.log"), "utf8"), /exit 7\n.*EBUSY: bash\.exe/s);
	assert.throws(() => install("keeps", next), /bun exited 0 but left .*@1\.2\.3, expected 1\.2\.4/);
	assert.throws(() => install("tears", next), /win32-x64: bash\.exe size is 4, expected 18/);
	assert.equal(install("installs", next), 0);
});

test("a consumer takes every senpi package from the packed tarballs", (t) => {
	const root = tempDir(t);
	const packed = join(root, "packed");
	mkdirSync(packed);
	const names = ["ai", "agent-core", "tui", "pty", "telemetry", "realm-registry", "codemode"].map((name) => `senpi-${name}`);
	const packages = ["senpi", ...names].map((name) => ({ name: `@code-yeongyu/${name}`, tarball: `${name}.tgz` }));
	writeFileSync(join(packed, "manifest.json"), JSON.stringify({ packages }));
	for (const pm of ["npm", "pnpm"]) {
		const dir = join(root, pm);
		writeConsumer({ dir, pm, ...packedSenpi({ packed, dir }) });
		const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
		assert.deepEqual(manifest.dependencies, { "@code-yeongyu/senpi": "file:../packed/senpi.tgz" });
		const { overrides } = pm === "pnpm" ? parse(readFileSync(join(dir, "pnpm-workspace.yaml"), "utf8")) : manifest;
		assert.deepEqual(Object.values(overrides).sort(), names.map((name) => `file:../packed/${name}.tgz`).sort());
	}
});

test("bun installs senpi's own packages from the packed files, whether npm has their version or not", (t) => {
	const root = tempDir(t);
	const version = "9999.1.1-7";
	const pack = (name, fields) => {
		const dir = join(root, name);
		mkdirSync(join(dir, "package"), { recursive: true });
		writeFileSync(join(dir, "package/package.json"), JSON.stringify({ name: `@code-yeongyu/${name}`, version, ...fields }));
		mkdirSync(join(root, "packed"), { recursive: true });
		assert.equal(spawnSync("tar", ["-czf", `../packed/${name}.tgz`, "package"], { cwd: dir }).status, 0);
	};
	pack("senpi-ai", { description: "packed here" });
	pack("senpi", { dependencies: { "@earendil-works/pi-ai": `npm:@code-yeongyu/senpi-ai@${version}` } });
	const dir = join(root, "consumer");
	writeConsumer({ dir, pm: "bun", dependencies: { "@code-yeongyu/senpi": "file:../packed/senpi.tgz" } });
	const install = (...command) =>
		spawnSync(command[0], command.slice(1), { cwd: dir, encoding: "utf8", env: { ...process.env, BUN_INSTALL_CACHE_DIR: join(root, "cache") } });
	const { status, stderr } = install(process.execPath, join(import.meta.dirname, "packed-registry.mjs"), join(root, "packed"), "bun", "install");
	assert.equal(status, 0, stderr);
	const installed = JSON.parse(readFileSync(join(dir, "node_modules/@earendil-works/pi-ai/package.json"), "utf8"));
	assert.deepEqual([installed.version, installed.description], [version, "packed here"]);
	// What is not packed is not fetched from npm: the row would test another package than it says.
	writeConsumer({ dir, pm: "bun", dependencies: { "@code-yeongyu/senpi-tui": "latest" } });
	const missing = install(process.execPath, join(import.meta.dirname, "packed-registry.mjs"), join(root, "packed"), "bun", "install");
	assert.notEqual(missing.status, 0);
	assert.match(missing.stderr, /senpi-tui is not among the packed files/);
});

test("the command measures nothing while the pin publishes nothing, and needs one mode", (t) => {
	const checkout = writeCheckout(tempDir(t), SCRIPTS, candidatePin);
	cpSync(join(import.meta.dirname, "..", PROCESS_TREE), join(checkout, PROCESS_TREE));
	const run = (...args) => spawnSync(process.execPath, [join(checkout, "scripts/shell-install-matrix.mjs"), ...args], { encoding: "utf8" });
	for (const mode of ["--pack", "--packed"]) {
		const result = run(mode, join(checkout, "absent"));
		assert.equal(result.status, 0, result.stderr);
		assert.match(result.stdout, /publishes no shell yet/);
	}
	for (const args of [[], ["--pack", "a", "--packed", "b"]]) assert.match(run(...args).stderr, /usage/);
	// The packages can come from another commit, which publishes another shell than this checkout.
	process.env.SHELL_PUBLISHED = '{"version":"1.2.3"}';
	t.after(() => delete process.env.SHELL_PUBLISHED);
	const other = run("--packed", join(checkout, "absent"));
	assert.equal(other.status, 1, other.stdout);
	assert.match(other.stderr, /run it on Windows|does not exist/);
});
