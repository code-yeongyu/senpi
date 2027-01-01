#!/usr/bin/env node
// The checked-in PTY prebuild carries a mark: a hash of the sources it was built from (senpi#7903). This compares the
// mark with the sources of the checkout, on any machine and without a build. `--update` builds and writes the prebuild,
// which only its own host can do.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { access, copyFile, mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const defaultRootDir = join(scriptDir, "..", "..", "..");
const NAPI_CLI_VERSION = "3.7.2";

const napiTargetByHost = new Map([
	["darwin-arm64", "aarch64-apple-darwin"],
	["darwin-x64", "x86_64-apple-darwin"],
	["linux-arm64", "aarch64-unknown-linux-gnu.2.17"],
	["linux-x64", "x86_64-unknown-linux-gnu.2.17"],
	["win32-arm64", "aarch64-pc-windows-msvc"],
	["win32-x64", "x86_64-pc-windows-msvc"],
]);

/** The one host whose prebuild is in the repository; the others come from native-prebuilds.yml. */
const CHECKED_IN_HOST = "darwin-arm64";

function getVendoredPrebuildPath(rootDir, host) {
	return join(rootDir, "packages", "pty", "native", "prebuilds", host, `senpi_pty.${host}.node`);
}

const CRATE = "crates/senpi-pty";
const MARK = "senpi-pty-source:";

/** The lock entries of the crate and everything it depends on, so a bump of another crate's dependency changes nothing. */
function lockedPackages(lock) {
	const entries = lock.split(/^\[\[package\]\]$/m).slice(1).map((text) => {
		const field = (name) => new RegExp(`^${name} = "(.*)"$`, "m").exec(text)?.[1];
		const dependencies = /^dependencies = \[([^\]]*)\]/m.exec(text)?.[1] ?? "";
		return { name: field("name"), version: field("version"), checksum: field("checksum"), dependencies: [...dependencies.matchAll(/"([^"]+)"/g)].map((match) => match[1]) };
	});
	// A dependency names a version only when the lock has several.
	const find = (dependency) => {
		const [name, version] = dependency.split(" ");
		return entries.filter((entry) => entry.name === name && (version === undefined || entry.version === version));
	};
	const reached = new Set(find("senpi-pty"));
	if (reached.size !== 1) throw new Error("error: Cargo.lock does not name senpi-pty");
	for (const entry of reached) for (const dependency of entry.dependencies) for (const found of find(dependency)) reached.add(found);
	return [...reached].map(({ name, version, checksum }) => `${name} ${version} ${checksum ?? "local"}`).sort();
}

/** What a prebuild of this checkout carries. Tests and notes of the crate are not compiled into it. */
export async function sourceMark(rootDir = defaultRootDir) {
	const crate = join(rootDir, CRATE);
	const sources = (await readdir(join(crate, "src"), { recursive: true })).filter((name) => name.endsWith(".rs") && !name.endsWith("_tests.rs"));
	const files = [join(crate, "Cargo.toml"), join(crate, "build.rs"), join(rootDir, "rust-toolchain.toml"), ...sources.map((name) => join(crate, "src", name))];
	const rows = await Promise.all(files.map(async (path) => {
		const text = (await readFile(path, "utf8")).replaceAll("\r\n", "\n");
		return `${relative(rootDir, path).split(sep).join("/")} ${createHash("sha256").update(text).digest("hex")}`;
	}));
	const packages = lockedPackages((await readFile(join(rootDir, "Cargo.lock"), "utf8")).replaceAll("\r\n", "\n"));
	return MARK + createHash("sha256").update([...rows.sort(), ...packages].join("\n")).digest("hex");
}

export async function checkPrebuildFreshness(options = {}) {
	const rootDir = options.rootDir ?? defaultRootDir;
	const host = options.host ?? CHECKED_IN_HOST;
	const file = getVendoredPrebuildPath(rootDir, host);
	const mark = await sourceMark(rootDir);
	if (options.update) {
		const tempDir = await mkdtemp(join(tmpdir(), `senpi-pty-prebuild-${host}-`));
		try {
			const build = options.build ?? buildHostPrebuild;
			const built = await build({ host, mark, outputDir: join(tempDir, "output"), rootDir, targetDir: join(rootDir, "target", "senpi-pty-prebuild", host) });
			await assertMark(built, mark, host);
			await mkdir(dirname(file), { recursive: true });
			await copyFile(built, file);
		} finally {
			await rm(tempDir, { force: true, recursive: true });
		}
		return { host, file, status: "updated" };
	}
	await assertFileExists(file, `error: missing checked-in prebuild for ${host}: ${file}`);
	await assertMark(file, mark, host);
	return { host, file, status: "fresh" };
}

async function assertMark(file, mark, host) {
	if ((await readFile(file)).includes(mark)) return;
	throw new Error(
		`error: stale prebuild for ${host}: ${file} was not built from these sources. Dispatch .github/workflows/pty-prebuild-refresh.yml for the open pull request`,
	);
}

async function buildHostPrebuild({ rootDir, host, mark, outputDir, targetDir }) {
	const napiTarget = napiTargetByHost.get(host);
	if (!napiTarget) throw new Error(`error: unsupported native prebuild host target ${host}`);
	await mkdir(outputDir, { recursive: true });
	await run(
		"npm",
		[
			"exec",
			"--yes",
			"--package",
			`@napi-rs/cli@${NAPI_CLI_VERSION}`,
			"--",
			"napi",
			"build",
			"--manifest-path",
			"crates/senpi-pty/Cargo.toml",
			"--package-json-path",
			"crates/senpi-pty/package.json",
			"--target",
			napiTarget,
			"--target-dir",
			targetDir,
			"--output-dir",
			outputDir,
			"--release",
			"--platform",
			"--",
			"--locked",
		],
		rootDir,
		mark,
	);

	const builtFile = join(outputDir, `senpi_pty.${host}.node`);
	await assertFileExists(builtFile, `error: napi build did not produce expected host target ${host}: ${builtFile}`);
	return builtFile;
}

function run(command, args, cwd, mark) {
	return new Promise((resolve, reject) => {
		const child = spawn(command, args, {
			cwd,
			env: { ...process.env, SENPI_PTY_SOURCE_MARK: mark, RUSTFLAGS: appendRustflags(process.env.RUSTFLAGS, `--remap-path-prefix=${cwd}=.`) },
			shell: false,
			stdio: "inherit",
		});
		child.on("error", reject);
		child.on("close", (code) => {
			if (code === 0) {
				resolve();
			} else {
				reject(new Error(`error: ${command} ${args.join(" ")} failed with exit ${code ?? 1}`));
			}
		});
	});
}

function appendRustflags(current, flag) {
	return current ? `${current} ${flag}` : flag;
}

async function assertFileExists(file, message) {
	try {
		await access(file, fsConstants.R_OK);
	} catch {
		throw new Error(message);
	}
}

function parseArgs(argv) {
	const options = {};
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--update") {
			options.update = true;
		} else if (arg === "--host") {
			options.host = argv[++i];
		} else if (arg.startsWith("--host=")) {
			options.host = arg.slice("--host=".length);
		} else if (arg === "--root") {
			options.rootDir = argv[++i];
		} else if (arg.startsWith("--root=")) {
			options.rootDir = arg.slice("--root=".length);
		} else {
			throw new Error(`error: unknown argument ${arg}`);
		}
	}
	return options;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	try {
		const result = await checkPrebuildFreshness(parseArgs(process.argv.slice(2)));
		console.log(`${result.status} native prebuild for ${result.host}: ${result.file}`);
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		process.exit(1);
	}
}
