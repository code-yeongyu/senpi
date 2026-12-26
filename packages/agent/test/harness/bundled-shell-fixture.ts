import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect } from "vitest";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
export const target = "win32-x64";
export const files = { "bash.exe": { size: 11 }, "sh.exe": { size: 7 }, "tools/timeout.exe": { size: 9 } };
export function install(dir: string, host = target) {
	mkdirSync(join(dir, "tools"), { recursive: true });
	for (const [name, info] of Object.entries(files)) writeFileSync(join(dir, name), Buffer.alloc(info.size));
	writeFileSync(join(dir, "manifest.json"), JSON.stringify({ target: host, files }));
}
export function fixture() {
	const root = mkdtempSync(join(tmpdir(), "shell-"));
	roots.push(root);
	const beside = join(root, "native", "shell", target);
	const pkg = join(root, "package");
	const options = {
		expected: { version: "1.0.0", artifacts: { [target]: { files } } },
		platform: "win32",
		arch: "x64",
		execPath: join(root, "senpi.exe"),
		install: "unpacking" as const,
		packageDir(name: string) {
			expect(name).toBe("@code-yeongyu/senpi-shell-win32-x64");
			return pkg;
		},
		readText: (path: string) => readFileSync(path, "utf8"),
		fileSize: (path: string) => statSync(path, { throwIfNoEntry: false })?.size,
	};
	return { beside, pkg, options };
}
