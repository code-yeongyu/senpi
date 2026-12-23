import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { bundledShellBlockedHint, locateBundledShell, noBashShellMessage } from "../../src/node.ts";
import { fixture, install } from "./bundled-shell-fixture.ts";

const npmAction = "; reinstall with optional dependencies to restore it.";
const binaryAction =
	"; allow bash.exe in your antivirus or security software if it was quarantined or blocked, " +
	"delete that folder and restart to unpack it again, or use Git for Windows, a bash on PATH or shellPath.";
it.each([
	["binary", "a missing file", "Missing bash.exe; antivirus software may have quarantined the file"],
	["binary", "a wrong size", "bash.exe: 10 bytes, manifest.json expects 11"],
	["binary", "a blocked start", "refused to start (EACCES)"],
	["npm", "a missing file", "Missing bash.exe; antivirus software may have quarantined the file"],
	["npm", "a wrong size", "bash.exe: 10 bytes, manifest.json expects 11"],
	["npm", "a blocked start", "refused to start (EACCES)"],
] as const)("tells a %s install how to recover from %s", (kind, fault, reason) => {
	const { beside, pkg, options } = fixture();
	const dir = kind === "binary" ? beside : pkg;
	const bash = join(dir, "bash.exe");
	install(dir);
	if (fault === "a missing file") rmSync(bash);
	if (fault === "a wrong size") writeFileSync(bash, Buffer.alloc(10));
	// Where the shell was found decides, not how the running program was built.
	const bundled = locateBundledShell({
		...options,
		standalone: kind === "npm",
		canStart: () => ({ ok: false, code: "EACCES" }),
	});
	if (bundled.kind === "found") throw new Error("expected a failure");
	const message = noBashShellMessage({ gitBashSearched: ["git-bash"], bundled });
	const hint = fault === "a blocked start" ? `\n${bundledShellBlockedHint(bash)}` : "";
	const action = kind === "binary" ? binaryAction : npmAction;
	expect(message.startsWith("No bash shell found.")).toBe(true);
	expect(message).toContain("Searched Git Bash in:\n  git-bash\n");
	expect(message.endsWith(`\nBundled shell invalid at ${dir}: ${reason}${action}${hint}`)).toBe(true);
	expect(message.includes("optional dependencies")).toBe(kind === "npm");
});
it.each([
	["binary", true],
	["npm", false],
] as const)("tells a %s install how to get a bundled shell found nowhere", (install, standalone) => {
	const { beside, pkg, options } = fixture();
	const bundled = locateBundledShell({ ...options, standalone });
	expect(bundled).toEqual({ kind: "missing", searched: [beside, pkg], install });
	if (bundled.kind === "found") throw new Error("expected a failure");
	const message = noBashShellMessage({ gitBashSearched: ["git-bash"], bundled });
	const [first, last] =
		install === "binary"
			? [
					`Allow bash.exe in your antivirus or security software if it was quarantined or blocked, delete ${beside}, and restart to unpack it again`,
					`Bundled shell missing at ${beside}${binaryAction}`,
				]
			: [
					"Reinstall with optional dependencies to get the bundled shell",
					`Bundled shell missing (searched ${beside}, ${pkg}; omitting optional dependencies leaves it out)${npmAction}`,
				];
	expect(message).toContain(`  1. ${first}\n`);
	expect(message.endsWith(`\n${last}`)).toBe(true);
	expect(message.includes("optional dependencies")).toBe(install === "npm");
});
