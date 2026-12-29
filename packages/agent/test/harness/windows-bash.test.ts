import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
	type BundledShellFailure,
	bundledShellBlockedHint,
	bundledShellHost,
	gitBashCandidates,
	locateBundledShell,
	noBashShellMessage,
	readWindowsShellMode,
	WINDOWS_SHELL_MODE_ENV,
	wslLauncherFailed,
	wslLauncherFailureHint,
} from "../../src/node.ts";
import { files, fixture, install, target } from "./bundled-shell-fixture.ts";

it("found beside the executable", async () => {
	const { beside, options } = fixture();
	install(beside);
	expect(
		await locateBundledShell({
			...options,
			packageDir: () => {
				throw new Error("unexpected lookup");
			},
		}),
	).toEqual({
		kind: "found",
		dir: beside,
		bash: join(beside, "bash.exe"),
		manifest: { target, files },
	});
});
it("found through the package directory", async () => {
	const { pkg, options } = fixture();
	install(pkg);
	expect(await locateBundledShell(options)).toMatchObject({ kind: "found", dir: pkg });
});
it("first candidate invalid by size is reported as invalid", async () => {
	const { beside, pkg, options } = fixture();
	install(beside);
	install(pkg);
	writeFileSync(join(beside, "bash.exe"), Buffer.alloc(10));
	expect(await locateBundledShell(options)).toMatchObject({
		kind: "invalid",
		dir: beside,
		reason: expect.stringMatching(/10.*11|11.*10/),
	});
});
it("a size equal to the manifest but different from expected is invalid", async () => {
	const { beside, options } = fixture();
	install(beside);
	const expected = { version: "1.0.0", artifacts: { [target]: { files: { ...files, "bash.exe": { size: 12 } } } } };
	expect(await locateBundledShell({ ...options, expected })).toMatchObject({
		kind: "invalid",
		reason: expect.stringContaining("12"),
	});
});
it("a file whose content does not match the pin is invalid and nothing is started", async () => {
	const { beside, options } = fixture();
	install(beside);
	const canStart = () => {
		throw new Error("unexpected start");
	};
	expect(await locateBundledShell({ ...options, canStart, damagedFile: () => "tools/timeout.exe" })).toMatchObject({
		kind: "invalid",
		dir: beside,
		reason: expect.stringMatching(/^tools\/timeout\.exe: .* pin 1\.0\.0$/),
	});
});
it.each(["sh.exe", "tools/timeout.exe", "manifest.json"])("a missing %s is invalid", async (name) => {
	const { beside, options } = fixture();
	install(beside);
	rmSync(join(beside, name));
	expect(await locateBundledShell(options)).toMatchObject({ kind: "invalid", reason: expect.stringContaining(name) });
});
it("rejects an arm64 manifest on x64", async () => {
	const { beside, options } = fixture();
	install(beside, "win32-arm64");
	expect(await locateBundledShell(options)).toMatchObject({
		kind: "invalid",
		reason: expect.stringContaining("win32-arm64"),
	});
});
it("missing lists both searched paths", async () => {
	const { beside, pkg, options } = fixture();
	expect(await locateBundledShell(options)).toEqual({
		kind: "missing",
		searched: [beside, pkg],
		install: "unpacking",
	});
});
it("a Linux host has one program, and none before the pin names it", async () => {
	const { beside, options } = fixture();
	const dir = beside.replace(target, "linux-arm64");
	const files = { bash: { size: 5 } };
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "bash"), "shell");
	writeFileSync(join(dir, "manifest.json"), JSON.stringify({ target: "linux-arm64", files }));
	const linux = { ...options, platform: "linux", arch: "arm64" };
	expect(await locateBundledShell(linux)).toEqual({ kind: "missing", searched: [] });
	const expected = { version: "1.1.0", artifacts: { "linux-arm64": { files } } };
	expect(await locateBundledShell({ ...linux, expected })).toMatchObject({ kind: "found", bash: join(dir, "bash") });
});
it("a system no shell is built for is undefined", () => {
	expect(bundledShellHost("linux", "x64")).toBe("linux-x64");
	expect(bundledShellHost("darwin", "arm64")).toBe("darwin-arm64");
	expect(bundledShellHost("freebsd", "x64")).toBeUndefined();
	expect(bundledShellHost("win32", "ia32")).toBeUndefined();
	expect(bundledShellHost("win32", "arm64")).toBe("win32-arm64");
});
it("mode parsing", () => {
	expect(WINDOWS_SHELL_MODE_ENV).toBe("SENPI_WINDOWS_SHELL");
	for (const value of [undefined, "", "auto"])
		expect(readWindowsShellMode({ SENPI_WINDOWS_SHELL: value })).toBe("auto");
	for (const value of ["installed", "bundled"])
		expect(readWindowsShellMode({ SENPI_WINDOWS_SHELL: value })).toBe(value);
	expect(() => readWindowsShellMode({ SENPI_WINDOWS_SHELL: "Bundled" })).toThrow(/SENPI_WINDOWS_SHELL.*auto.*bundled/);
});
it("message contains every searched path", () => {
	const gitBashSearched = gitBashCandidates({ ProgramFiles: "one", "ProgramFiles(x86)": "two" });
	expect(gitBashSearched).toEqual(["one\\Git\\bin\\bash.exe", "two\\Git\\bin\\bash.exe"]);
	const searched: [string, string] = ["beside", "package-dir"];
	const message = noBashShellMessage({ gitBashSearched, bundled: { kind: "missing", searched, install: "npm" } });
	for (const text of [...gitBashSearched, ...searched, "optional dependencies", "reinstall"])
		expect(message).toContain(text);
	expect(
		noBashShellMessage({
			gitBashSearched,
			bundled: { kind: "invalid", dir: "bad", reason: "wrong size", install: "npm" },
		}),
	).toContain("wrong size");
});
it.each<[string, BundledShellFailure, string[]]>([
	[
		"missing",
		{ kind: "missing", searched: ["beside"], install: "npm" },
		["optional dependencies", "git-scm.com", "PATH", "shellPath"],
	],
	[
		"missing from a self-unpacking binary",
		{ kind: "missing", searched: ["beside", "package"], install: "unpacking" },
		["delete beside, and restart", "git-scm.com", "PATH", "shellPath"],
	],
	["not built for this host", { kind: "missing", searched: [] }, ["git-scm.com", "PATH", "shellPath"]],
	[
		"blocked",
		{ kind: "invalid", dir: "bad", reason: "x", install: "npm", blocked: true },
		["git-scm.com", "PATH", "shellPath"],
	],
	[
		"damaged",
		{ kind: "invalid", dir: "bad", reason: "Missing sh.exe", install: "unpacking" },
		["git-scm.com", "PATH", "shellPath"],
	],
])(
	"numbers every option, the likeliest first, when the bundled shell is %s (senpi#9159)",
	(_name, bundled, options) => {
		const lines = noBashShellMessage({ gitBashSearched: [], bundled }).split("\n");
		expect(lines.filter((line) => /^ {2}\d\. /.test(line))).toEqual(
			options.map((text, index) => expect.stringMatching(new RegExp(`^  ${index + 1}\\. .*${text}`))),
		);
	},
);
it("expected: null ignores a complete directory", async () => {
	const { beside, options } = fixture();
	install(beside);
	expect(await locateBundledShell({ ...options, expected: null })).toEqual({ kind: "missing", searched: [] });
});
it.each(["bash.exe", "sh.exe", "tools/timeout.exe"])("missing %s mentions quarantine", async (name) => {
	const { beside, options } = fixture();
	install(beside);
	rmSync(join(beside, name));
	const bundled = await locateBundledShell(options);
	if (bundled.kind !== "invalid") throw new Error(bundled.kind);
	expect(noBashShellMessage({ gitBashSearched: [], bundled })).toMatch(/antivirus.*quarantined/i);
});
it("a refusing canStart reports a blocked shell and ends with the hint", async () => {
	const { beside, options } = fixture();
	install(beside);
	const bash = join(beside, "bash.exe");
	const bundled = await locateBundledShell({
		...options,
		canStart(path) {
			expect(path).toBe(bash);
			return { ok: false, code: "EACCES" };
		},
	});
	expect(bundled).toEqual({
		kind: "invalid",
		dir: beside,
		reason: "refused to start (EACCES)",
		install: "unpacking",
		blocked: true,
	});
	if (bundled.kind !== "invalid") throw new Error(bundled.kind);
	const hint = bundledShellBlockedHint(bash);
	for (const text of [bash, "antivirus", "Smart App Control", "Git for Windows", "shellPath"])
		expect(hint).toContain(text);
	expect(noBashShellMessage({ gitBashSearched: [], bundled }).endsWith(hint)).toBe(true);
});
it("does not call canStart when a size check fails", async () => {
	const { beside, options } = fixture();
	install(beside);
	writeFileSync(join(beside, "tools/timeout.exe"), Buffer.alloc(1));
	const result = await locateBundledShell({
		...options,
		canStart() {
			throw new Error("unexpected probe");
		},
	});
	expect(result.kind).toBe("invalid");
});
it("explains an unavailable bundled shell without suggesting a reinstall when nothing was searched", () => {
	const message = noBashShellMessage({ gitBashSearched: [], bundled: { kind: "missing", searched: [] } });
	expect(message).toContain("Bundled shell is not available for this build or host.");
	expect(message).not.toMatch(/searched ;|optional dependencies|reinstall/i);
});

it("names the bundled shell only when the WSL launcher itself failed", () => {
	// A Linux command exits 0-255: grep with no match (1) and command-not-found (127) are the command's own failure.
	expect(wslLauncherFailed(1, "no match\n")).toBe(false);
	expect(wslLauncherFailed(127, "bash: nope: command not found\n")).toBe(false);
	expect(wslLauncherFailed(126, "bash: ./x: Permission denied\n")).toBe(false);
	// An exit code outside 0-255 came from Windows or WSL (Windows shows 4294967295 or -1).
	expect(wslLauncherFailed(4294967295, "")).toBe(true);
	expect(wslLauncherFailed(-1, "")).toBe(true);
	// WSL's own error id, including when wsl.exe prints UTF-16 with NUL bytes between characters.
	expect(
		wslLauncherFailed(
			1,
			"There is no distribution with the supplied name.\r\nError code: Wsl/Service/WSL_E_DISTRO_NOT_FOUND\r\n",
		),
	).toBe(true);
	expect(wslLauncherFailed(1, "E\0r\0r\0o\0r\0 \0c\0o\0d\0e\0:\0 \0W\0s\0l\0/\0S\0e\0r\0v\0i\0c\0e\0/")).toBe(true);
	// A command that prints the exact WSL error signature is indistinguishable and gets the hint: a deliberate choice.
	expect(wslLauncherFailed(1, "Error code: Wsl/Service/WSL_E_DISTRO_NOT_FOUND\n")).toBe(true);
	expect(wslLauncherFailed(0, "Error code: Wsl/Service/x\n")).toBe(false);
	expect(wslLauncherFailureHint()).toContain("SENPI_WINDOWS_SHELL=bundled");
});
