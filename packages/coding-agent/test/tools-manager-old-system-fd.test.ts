import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getBinDir } from "../src/config.ts";
import { ensureTool, type ToolStatus } from "../src/utils/tools-manager.ts";

// Debian 12 ships fd 8.6 and Ubuntu 22.04 ships 8.3. Both reject the flag that every search outside a repository needs.
const OLD_FD = `#!/bin/sh
for arg; do
	[ "$arg" = --no-require-git ] && echo "error: Found argument '--no-require-git' which wasn't expected" >&2 && exit 2
done
echo "fd 8.6.0"
`;
const NEW_FD = '#!/bin/sh\necho "fd 10.4.2"\n';

describe.skipIf(process.platform === "win32")("ensureTool with an old fd on PATH", () => {
	let root: string;
	let bin: string;
	let statuses: ToolStatus[];
	const ensure = () => ensureTool("fd", (status) => statuses.push(status));
	const install = (name: string, script: string) => writeFileSync(join(bin, name), script, { mode: 0o755 });

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "old-system-fd-"));
		bin = join(root, "bin");
		mkdirSync(bin);
		statuses = [];
		vi.stubEnv("PATH", [bin, "/usr/bin", "/bin"].join(delimiter));
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		rmSync(root, { force: true, recursive: true });
		rmSync(join(getBinDir(), "fd"), { force: true });
	});

	it("installs the managed fd instead, also when two searches ask at once", async () => {
		vi.stubEnv("PI_OFFLINE", undefined);
		install("fd", OLD_FD);
		install("fdfind", OLD_FD);
		mkdirSync(join(root, "release"));
		writeFileSync(join(root, "release", "fd"), NEW_FD, { mode: 0o755 });
		execFileSync("tar", ["czf", join(root, "fd.tar.gz"), "-C", join(root, "release"), "fd"]);
		const archive = readFileSync(join(root, "fd.tar.gz"));
		const location = "/sharkdp/fd/releases/tag/v10.4.2";
		vi.stubGlobal("fetch", async (url: string) =>
			url.endsWith("/latest") ? new Response(null, { status: 302, headers: { location } }) : new Response(archive),
		);

		const managed = join(getBinDir(), "fd");
		expect(await Promise.all([ensure(), ensure()])).toEqual([managed, managed]);
		expect(readFileSync(managed, "utf8")).toBe(NEW_FD);
		expect(readdirSync(getBinDir()).filter((name) => name !== "fd" && name.includes("fd"))).toEqual([]);
		expect(statuses[0]).toEqual({ type: "info", message: "fd on PATH is too old. Downloading..." });
	});

	it("keeps the old fd when offline, and says so once", async () => {
		install("fd", OLD_FD);
		install("fdfind", OLD_FD);

		expect(await ensure()).toBe("fd");
		expect(await ensure()).toBe("fd");
		expect(statuses).toEqual([
			{ type: "warning", message: "fd on PATH is too old. Offline mode enabled, skipping download." },
		]);
	});

	it("prefers a newer fdfind over an old fd", async () => {
		install("fd", OLD_FD);
		install("fdfind", NEW_FD);

		expect(await ensure()).toBe("fdfind");
		expect(statuses).toEqual([]);
	});

	it("keeps a system fd that knows the flag", async () => {
		install("fd", NEW_FD);

		expect(await ensure()).toBe("fd");
		expect(statuses).toEqual([]);
	});
});
