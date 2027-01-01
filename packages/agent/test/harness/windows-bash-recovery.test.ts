import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { bundledShellBlockedHint, locateBundledShell, noBashShellMessage } from "../../src/node.ts";
import { fixture, install } from "./bundled-shell-fixture.ts";

const allow = "llow bash.exe in your antivirus or security software if it was quarantined or blocked";
const other = "or use Git for Windows, a bash on PATH or shellPath.";
const kinds = [
	{
		kind: "npm",
		option: () => "Reinstall with optional dependencies to get the bundled shell",
		missing: (beside: string, pkg: string) =>
			`missing (searched ${beside}, ${pkg}; omitting optional dependencies leaves it out)`,
		action: "reinstall with optional dependencies to restore it.",
	},
	{
		kind: "unpacking",
		option: (beside: string) => `A${allow}, delete ${beside}, and restart to unpack it again`,
		missing: (beside: string) => `missing at ${beside}`,
		action: `a${allow}, delete that folder and restart to unpack it again, ${other}`,
	},
	{
		kind: "archive",
		option: () => `A${allow} and extract the release archive again`,
		missing: (beside: string) => `missing at ${beside}`,
		action: `a${allow} and extract the release archive again, ${other}`,
	},
] as const;

describe.each(kinds)("the way out for a shell installed as $kind", ({ kind, option, missing, action }) => {
	it.each([
		["a missing file", "Missing bash.exe; antivirus software may have quarantined the file"],
		["a wrong size", "bash.exe: 10 bytes, manifest.json expects 11"],
		["a blocked start", "refused to start (EACCES)"],
		["nothing found", undefined],
	])("%s", async (fault, reason) => {
		const { beside, pkg, options } = fixture();
		const dir = kind === "npm" ? pkg : beside;
		const bash = join(dir, "bash.exe");
		if (reason) install(dir);
		if (fault === "a missing file") rmSync(bash);
		if (fault === "a wrong size") writeFileSync(bash, Buffer.alloc(10));
		const canStart = () => ({ ok: false, code: "EACCES" }) as const;
		const bundled = await locateBundledShell({ ...options, install: kind, canStart });
		if (bundled.kind === "found") throw new Error("expected a failure");
		const message = noBashShellMessage({ gitBashSearched: ["git-bash"], bundled });
		const cause = reason ? `invalid at ${dir}: ${reason}` : missing(beside, pkg);
		const hint = fault === "a blocked start" ? `\n${bundledShellBlockedHint(bash)}` : "";
		const first = reason ? "Install Git for Windows: https://git-scm.com/download/win" : option(beside);
		expect(bundled).toMatchObject({ install: kind });
		expect(message.startsWith(`No bash shell found. Options:\n  1. ${first}\n`)).toBe(true);
		expect(message).toContain("Searched Git Bash in:\n  git-bash\n");
		expect(message.endsWith(`\nBundled shell ${cause}; ${action}${hint}`)).toBe(true);
	});
});

it("reports a broken package as npm, whatever runs it", async () => {
	const { pkg, options } = fixture();
	install(pkg, "win32-arm64");
	expect(await locateBundledShell({ ...options, install: "archive" })).toMatchObject({ dir: pkg, install: "npm" });
});
