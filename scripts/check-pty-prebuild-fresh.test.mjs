import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { checkPrebuildFreshness, sourceMark } from "../packages/pty/native/check-prebuild-fresh.mjs";

const PREBUILD = "packages/pty/native/prebuilds/darwin-arm64/senpi_pty.darwin-arm64.node";
const entry = (name, version, dependencies = []) =>
	`[[package]]\nname = "${name}"\nversion = "${version}"\nchecksum = "${name}-${version}"\ndependencies = [\n${dependencies.map((one) => ` "${one}",\n`).join("")}]\n`;

/** A checkout whose crate depends on `used 2`, which depends on `deep`; `other` belongs to another crate. */
async function checkout(t, { built = true } = {}) {
	const root = await mkdtemp(join(tmpdir(), "senpi-pty-prebuild-"));
	t.after(() => rm(root, { force: true, recursive: true }));
	const write = async (path, text) => {
		await mkdir(dirname(join(root, path)), { recursive: true });
		await writeFile(join(root, path), text);
	};
	await write("crates/senpi-pty/Cargo.toml", "[package]");
	await write("crates/senpi-pty/build.rs", "fn main() {}");
	await write("crates/senpi-pty/src/lib.rs", "mod session;");
	await write("crates/senpi-pty/src/session_tests.rs", "// a test");
	await write("rust-toolchain.toml", 'channel = "1.100.1"');
	await write("Cargo.lock", [entry("senpi-pty", "0.0.0", ["used 2.0.0"]), entry("used", "1.0.0"), entry("used", "2.0.0", ["deep"]), entry("deep", "1.0.0"), entry("other", "1.0.0")].join("\n"));
	if (built) await write(PREBUILD, `binary ${await sourceMark(root)} binary`);
	return root;
}

test("the checked-in prebuild was built from the sources of this checkout", async () => {
	assert.equal((await checkPrebuildFreshness()).status, "fresh");
});

test("a missing prebuild and one without a mark are refused", async (t) => {
	const root = await checkout(t, { built: false });
	await assert.rejects(checkPrebuildFreshness({ rootDir: root }), /missing checked-in prebuild for darwin-arm64/);
	await mkdir(dirname(join(root, PREBUILD)), { recursive: true });
	await writeFile(join(root, PREBUILD), "binary");
	await assert.rejects(checkPrebuildFreshness({ rootDir: root }), /stale prebuild for darwin-arm64: .*pty-prebuild-refresh\.yml/);
});

test("a change of the crate, its dependencies or the compiler makes the prebuild stale", async (t) => {
	const replace = (path, from, to) => async (root) => writeFile(join(root, path), (await readFile(join(root, path), "utf8")).replace(from, to));
	for (const [name, change, stale] of [
		["nothing", async () => {}, false],
		["a source", (root) => appendFile(join(root, "crates/senpi-pty/src/lib.rs"), "// more"), true],
		["a new source", (root) => writeFile(join(root, "crates/senpi-pty/src/new.rs"), ""), true],
		["the compiler", replace("rust-toolchain.toml", "1.100.1", "1.101.0"), true],
		["a dependency of a dependency", replace("Cargo.lock", "deep-1.0.0", "deep-1.0.1"), true],
		["a test", (root) => appendFile(join(root, "crates/senpi-pty/src/session_tests.rs"), "// more"), false],
		["another crate's dependency", replace("Cargo.lock", "other-1.0.0", "other-1.0.1"), false],
		["another version of a dependency", replace("Cargo.lock", "used-1.0.0", "used-1.0.1"), false],
		["Windows line ends", replace("Cargo.lock", /\n/g, "\r\n"), false],
	]) {
		const root = await checkout(t);
		await change(root);
		const check = checkPrebuildFreshness({ rootDir: root });
		if (stale) await assert.rejects(check, /stale prebuild/, name);
		else assert.equal((await check).status, "fresh", name);
	}
});

test("--update writes a build that carries the mark, and refuses one that does not", async (t) => {
	const root = await checkout(t, { built: false });
	const build = (text) => async ({ outputDir, mark }) => {
		await mkdir(outputDir, { recursive: true });
		await writeFile(join(outputDir, "built.node"), text(mark));
		return join(outputDir, "built.node");
	};
	await assert.rejects(checkPrebuildFreshness({ rootDir: root, update: true, build: build(() => "binary") }), /stale prebuild/);
	assert.equal((await checkPrebuildFreshness({ rootDir: root, update: true, build: build((mark) => `binary ${mark}`) })).status, "updated");
	assert.equal((await checkPrebuildFreshness({ rootDir: root })).status, "fresh");
});
