import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import {
	type BundledShellFailure,
	bundledShellBlockedHint,
	bundledShellHost,
	gitBashCandidates,
	locateBundledShell,
	noBashShellMessage,
	readWindowsShellMode,
	WINDOWS_SHELL_MODE_ENV,
} from "../../src/node.ts";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const target = "win32-x64";
const files = { "bash.exe": { size: 11 }, "sh.exe": { size: 7 }, "tools/timeout.exe": { size: 9 } };
function install(dir: string, host = target) {
	mkdirSync(join(dir, "tools"), { recursive: true });
	for (const [name, info] of Object.entries(files)) writeFileSync(join(dir, name), Buffer.alloc(info.size));
	writeFileSync(join(dir, "manifest.json"), JSON.stringify({ target: host, files }));
}
function fixture() {
	const root = mkdtempSync(join(tmpdir(), "shell-"));
	roots.push(root);
	const beside = join(root, "native", "shell", target);
	const pkg = join(root, "package");
	const options = {
		expected: { version: "1.0.0", artifacts: { [target]: { files } } },
		platform: "win32",
		arch: "x64",
		execPath: join(root, "senpi.exe"),
		packageDir(name: string) {
			expect(name).toBe("@code-yeongyu/senpi-shell-win32-x64");
			return pkg;
		},
		readText: (path: string) => readFileSync(path, "utf8"),
		fileSize: (path: string) => statSync(path, { throwIfNoEntry: false })?.size,
	};
	return { beside, pkg, options };
}

it("found beside the executable", () => {
	const { beside, options } = fixture();
	install(beside);
	expect(
		locateBundledShell({
			...options,
			packageDir: () => {
				throw new Error("unexpected lookup");
			},
		}),
	).toEqual({
		kind: "found",
		dir: beside,
		bash: join(beside, "bash.exe"),
		sh: join(beside, "sh.exe"),
		manifest: { target, files },
	});
});
it("found through the package directory", () => {
	const { pkg, options } = fixture();
	install(pkg);
	expect(locateBundledShell(options)).toMatchObject({ kind: "found", dir: pkg });
});
it("first candidate invalid by size is reported as invalid", () => {
	const { beside, pkg, options } = fixture();
	install(beside);
	install(pkg);
	writeFileSync(join(beside, "bash.exe"), Buffer.alloc(10));
	expect(locateBundledShell(options)).toMatchObject({
		kind: "invalid",
		dir: beside,
		reason: expect.stringMatching(/10.*11|11.*10/),
	});
});
it("a size equal to the manifest but different from expected is invalid", () => {
	const { beside, options } = fixture();
	install(beside);
	const expected = { version: "1.0.0", artifacts: { [target]: { files: { ...files, "bash.exe": { size: 12 } } } } };
	expect(locateBundledShell({ ...options, expected })).toMatchObject({
		kind: "invalid",
		reason: expect.stringContaining("12"),
	});
});
it.each(["sh.exe", "tools/timeout.exe", "manifest.json"])("a missing %s is invalid", (name) => {
	const { beside, options } = fixture();
	install(beside);
	rmSync(join(beside, name));
	expect(locateBundledShell(options)).toMatchObject({ kind: "invalid", reason: expect.stringContaining(name) });
});
it("rejects an arm64 manifest on x64", () => {
	const { beside, options } = fixture();
	install(beside, "win32-arm64");
	expect(locateBundledShell(options)).toMatchObject({
		kind: "invalid",
		reason: expect.stringContaining("win32-arm64"),
	});
});
it("missing lists both searched paths", () => {
	const { beside, pkg, options } = fixture();
	expect(locateBundledShell(options)).toEqual({ kind: "missing", searched: [beside, pkg] });
});
it("non-win32 host is undefined", () => {
	expect(bundledShellHost("linux", "x64")).toBeUndefined();
	expect(bundledShellHost("win32", "ia32")).toBeUndefined();
	expect(bundledShellHost("win32", "arm64")).toBe("win32-arm64");
});
it("mode parsing", () => {
	expect(WINDOWS_SHELL_MODE_ENV).toBe("SENPI_WINDOWS_SHELL");
	for (const value of [undefined, "", "auto"])
		expect(readWindowsShellMode({ SENPI_WINDOWS_SHELL: value })).toBe("auto");
	expect(readWindowsShellMode({ SENPI_WINDOWS_SHELL: "bundled" })).toBe("bundled");
	expect(() => readWindowsShellMode({ SENPI_WINDOWS_SHELL: "Bundled" })).toThrow(/SENPI_WINDOWS_SHELL.*auto.*bundled/);
});
it("message contains every searched path", () => {
	const gitBashSearched = gitBashCandidates({ ProgramFiles: "one", "ProgramFiles(x86)": "two" });
	expect(gitBashSearched).toEqual(["one\\Git\\bin\\bash.exe", "two\\Git\\bin\\bash.exe"]);
	const searched = ["beside", "package-dir"];
	const message = noBashShellMessage({ gitBashSearched, bundled: { kind: "missing", searched } });
	for (const text of [...gitBashSearched, ...searched, "optional dependencies", "reinstall"])
		expect(message).toContain(text);
	expect(
		noBashShellMessage({ gitBashSearched, bundled: { kind: "invalid", dir: "bad", reason: "wrong size" } }),
	).toContain("wrong size");
});
it.each<[string, BundledShellFailure, string[]]>([
	[
		"missing",
		{ kind: "missing", searched: ["beside"] },
		["optional dependencies", "git-scm.com", "PATH", "shellPath"],
	],
	["not built for this host", { kind: "missing", searched: [] }, ["git-scm.com", "PATH", "shellPath"]],
	["blocked", { kind: "invalid", dir: "bad", reason: "x", blocked: true }, ["git-scm.com", "PATH", "shellPath"]],
	["damaged", { kind: "invalid", dir: "bad", reason: "Missing sh.exe" }, ["git-scm.com", "PATH", "shellPath"]],
])(
	"numbers every option, the likeliest first, when the bundled shell is %s (senpi#9159)",
	(_name, bundled, options) => {
		const lines = noBashShellMessage({ gitBashSearched: [], bundled }).split("\n");
		expect(lines.filter((line) => /^ {2}\d\. /.test(line))).toEqual(
			options.map((text, index) => expect.stringMatching(new RegExp(`^  ${index + 1}\\. .*${text}`))),
		);
	},
);
it("expected: null ignores a complete directory", () => {
	const { beside, options } = fixture();
	install(beside);
	expect(locateBundledShell({ ...options, expected: null })).toEqual({ kind: "missing", searched: [] });
});
it.each(["bash.exe", "sh.exe", "tools/timeout.exe"])("missing %s mentions quarantine", (name) => {
	const { beside, options } = fixture();
	install(beside);
	rmSync(join(beside, name));
	const bundled = locateBundledShell(options);
	if (bundled.kind !== "invalid") throw new Error(bundled.kind);
	expect(noBashShellMessage({ gitBashSearched: [], bundled })).toMatch(/antivirus.*quarantined/i);
});
it("a refusing canStart reports a blocked shell and ends with the hint", () => {
	const { beside, options } = fixture();
	install(beside);
	const bash = join(beside, "bash.exe");
	const bundled = locateBundledShell({
		...options,
		canStart(path) {
			expect(path).toBe(bash);
			return { ok: false, code: "EACCES" };
		},
	});
	expect(bundled).toEqual({ kind: "invalid", dir: beside, reason: "refused to start (EACCES)", blocked: true });
	if (bundled.kind !== "invalid") throw new Error(bundled.kind);
	const hint = bundledShellBlockedHint(bash);
	for (const text of [bash, "antivirus", "Smart App Control", "Git for Windows", "shellPath"])
		expect(hint).toContain(text);
	expect(noBashShellMessage({ gitBashSearched: [], bundled }).endsWith(hint)).toBe(true);
});
it("does not call canStart when a size check fails", () => {
	const { beside, options } = fixture();
	install(beside);
	writeFileSync(join(beside, "tools/timeout.exe"), Buffer.alloc(1));
	const result = locateBundledShell({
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
