import childProcess from "node:child_process";
import { createHash } from "node:crypto";
import fs, { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as pin from "../../src/utils/bundled-shell-pin.generated.ts";
import { createDamageCheck, locateBundledWindowsShell } from "../../src/utils/bundled-shell.ts";

const CONTENT = { "bash.exe": "MZ bash", "sh.exe": "MZ sh", "tools/timeout.exe": "MZ timeout" };
const pinOf = (text: string) => ({ size: text.length, sha256: createHash("sha256").update(text).digest("hex") });
const files = {
	"bash.exe": pinOf(CONTENT["bash.exe"]),
	"sh.exe": pinOf(CONTENT["sh.exe"]),
	"tools/timeout.exe": pinOf(CONTENT["tools/timeout.exe"]),
};
const flipped = (text: string) => `${text.slice(0, -1)}${String.fromCharCode(text.charCodeAt(text.length - 1) ^ 1)}`;

let root: string;
let dir: string;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "bundled-shell-integrity-"));
	dir = join(root, "native", "shell", "win32-x64");
	mkdirSync(join(dir, "tools"), { recursive: true });
	for (const [name, text] of Object.entries(CONTENT)) writeFileSync(join(dir, name), text);
	writeFileSync(join(dir, "manifest.json"), JSON.stringify({ target: "win32-x64", files }));
});
afterEach(() => {
	vi.restoreAllMocks();
	syncBuiltinESMExports();
	rmSync(root, { recursive: true, force: true });
});

/** Replaces a file; tiny writes can share one tick of the file system's clock, which hashing ~76 MB never does. */
function replace(path: string, text: string): void {
	const before = statSync(path).ctimeMs;
	do writeFileSync(path, text);
	while (statSync(path).ctimeMs === before);
}

/** The shell files opened while `run` runs. */
function opened(run: () => unknown): string[] {
	const open = vi.spyOn(fs, "openSync");
	syncBuiltinESMExports();
	run();
	const names = open.mock.calls.map(([path]) => String(path)).filter((path) => path.endsWith(".exe"));
	open.mockRestore();
	syncBuiltinESMExports();
	return names.map((path) => path.slice(dir.length + 1).replaceAll("\\", "/"));
}

const spawned = (error?: Error) => ({
	pid: 0,
	status: error ? null : 0,
	stdout: "",
	stderr: "",
	signal: null,
	output: [],
	error,
});

/** Makes this process a win32 senpi beside the shell in `dir`; returns the spy that answers its starts. */
function windowsHost() {
	const windows = { platform: "win32", arch: "x64", execPath: join(root, "senpi.exe") };
	for (const [key, value] of Object.entries(windows))
		Object.defineProperty(process, key, { configurable: true, value });
	vi.spyOn(pin as { BUNDLED_SHELL_PIN: unknown }, "BUNDLED_SHELL_PIN", "get").mockReturnValue({
		version: "1.0.0",
		artifacts: { "win32-x64": { files } },
	});
	const spawnSync = vi.spyOn(childProcess, "spawnSync").mockImplementation(() => spawned());
	syncBuiltinESMExports();
	return spawnSync;
}

describe("the content of the bundled shell", () => {
	const own = ["platform", "arch", "execPath"].map(
		(key) => [key, Object.getOwnPropertyDescriptor(process, key)] as const,
	);
	afterEach(() => {
		for (const [key, descriptor] of own) if (descriptor) Object.defineProperty(process, key, descriptor);
	});

	it.each(["bash.exe", "sh.exe", "tools/timeout.exe"] as const)(
		"one flipped byte in %s makes the shell invalid before it is started",
		(name) => {
			const started = windowsHost();
			writeFileSync(join(dir, name), flipped(CONTENT[name]));

			expect(locateBundledWindowsShell()).toMatchObject({
				kind: "invalid",
				dir,
				reason: expect.stringMatching(new RegExp(`^${name}: .*pin 1\\.0\\.0`)),
			});
			expect(started).not.toHaveBeenCalled();
		},
	);

	it.each(["writable", "read-only"])(
		"is read once in a %s folder while every command asks a refused shell to start again, until it is allowed",
		(folder) => {
			const spawnSync = windowsHost();
			spawnSync.mockImplementation(() => spawned(Object.assign(new Error("EACCES"), { code: "EACCES" })));
			if (folder === "read-only") {
				vi.spyOn(fs, "writeFileSync").mockImplementation(() => {
					throw Object.assign(new Error("EACCES"), { code: "EACCES" });
				});
				syncBuiltinESMExports();
			}
			const command = () => locateBundledWindowsShell();
			const refused = { kind: "invalid", reason: "refused to start (EACCES)", blocked: true };

			expect(opened(() => expect(command()).toMatchObject(refused))).toEqual(Object.keys(CONTENT));
			expect(opened(() => expect(command()).toMatchObject(refused))).toEqual([]);
			expect(opened(() => expect(command()).toMatchObject(refused))).toEqual([]);
			expect(spawnSync).toHaveBeenCalledTimes(3);

			spawnSync.mockImplementation(() => spawned());
			expect(opened(() => expect(command()).toMatchObject({ kind: "found", dir }))).toEqual([]);
			expect(spawnSync).toHaveBeenCalledTimes(4);
		},
	);

	it("is read once per install: neither the next command nor the next process reads it again", () => {
		const first = createDamageCheck();
		expect(opened(() => expect(first(dir, files)).toBeUndefined())).toEqual(Object.keys(CONTENT));
		expect(opened(() => expect(first(dir, files)).toBeUndefined())).toEqual([]);
		expect(opened(() => expect(createDamageCheck()(dir, files)).toBeUndefined())).toEqual([]);
	});

	it("is read again after a file was replaced, even with the old size and modification time", () => {
		const check = createDamageCheck();
		const bash = join(dir, "bash.exe");
		utimesSync(bash, 1, 1);
		check(dir, files);
		replace(bash, flipped(CONTENT["bash.exe"]));
		utimesSync(bash, 1, 1);

		expect(check(dir, files)).toBe("bash.exe");
		expect(createDamageCheck()(dir, files)).toBe("bash.exe");
	});

	it("is read again for another pin", () => {
		createDamageCheck()(dir, files);
		const next = { ...files, "sh.exe": { ...files["sh.exe"], sha256: "0".repeat(64) } };

		expect(createDamageCheck()(dir, next)).toBe("sh.exe");
	});

	it("a damaged file is named without being read at every command, and a repaired one is accepted", () => {
		const check = createDamageCheck();
		const timeout = join(dir, "tools/timeout.exe");
		writeFileSync(timeout, flipped(CONTENT["tools/timeout.exe"]));
		expect(check(dir, files)).toBe("tools/timeout.exe");
		expect(opened(() => expect(check(dir, files)).toBe("tools/timeout.exe"))).toEqual([]);
		expect(existsSync(join(dir, ".senpi-verified"))).toBe(false);

		replace(timeout, CONTENT["tools/timeout.exe"]);
		expect(check(dir, files)).toBeUndefined();
	});

	it("is kept for the process alone when the folder cannot be written", () => {
		vi.spyOn(fs, "writeFileSync").mockImplementation(() => {
			throw Object.assign(new Error("EACCES"), { code: "EACCES" });
		});
		syncBuiltinESMExports();
		const check = createDamageCheck();

		expect(check(dir, files)).toBeUndefined();
		expect(opened(() => expect(check(dir, files)).toBeUndefined())).toEqual([]);
		expect(opened(() => createDamageCheck()(dir, files))).toEqual(Object.keys(CONTENT));
	});

	it("a file that cannot be read is left to the start probe, and asked again", () => {
		const check = createDamageCheck();
		const open = vi.spyOn(fs, "openSync").mockImplementation(() => {
			throw Object.assign(new Error("EPERM"), { code: "EPERM" });
		});
		syncBuiltinESMExports();
		expect(check(dir, files)).toBeUndefined();
		open.mockRestore();
		syncBuiltinESMExports();

		expect(opened(() => check(dir, files))).toEqual(Object.keys(CONTENT));
	});
});
