import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { engineOf, programVersionOf } from "./cli-support.ts";

const roots: string[] = [];

function fakeOmo(script: string, manifestVersion?: string): string {
	const root = mkdtempSync(join(tmpdir(), "engine-test-"));
	roots.push(root);
	const bin = join(root, "packages/omo-native/bin");
	mkdirSync(bin, { recursive: true });
	writeFileSync(join(bin, "omo.js"), script);
	if (manifestVersion !== undefined) {
		const manifest = join(root, "node_modules/@code-yeongyu/senpi");
		mkdirSync(manifest, { recursive: true });
		writeFileSync(join(manifest, "package.json"), JSON.stringify({ name: "@code-yeongyu/senpi", version: manifestVersion }));
	}
	return root;
}

const prints = (line: string): string => `#!/bin/sh\nprintf '%s\\n' '${line}'\n`;

afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("the engine version the report carries", () => {
	test("reads it from the program the launcher runs, including the published scheme suffix", async () => {
		const root = fakeOmo(prints("omo 5.1.193 (engine: senpi 2026.12.25-2; scheme nodef)"), "2026.12.25-2");
		expect(programVersionOf(root)).toEqual({ version: "5.1.193", engine: "2026.12.25-2" });
		expect(await engineOf(root)).toBe("2026.12.25-2");
	});

	test("accepts the older version line without a scheme suffix", async () => {
		const root = fakeOmo(prints("omo 1.0.0 (engine: senpi 1.0.0)"), "1.0.0");
		expect(await engineOf(root)).toBe("1.0.0");
	});

	test("refuses when the program prints a different engine than the installed manifest expects", async () => {
		const root = fakeOmo(prints("omo 5.1.193 (engine: senpi 2026.12.27-15; scheme nodef)"), "2026.12.25-2");
		await expect(engineOf(root)).rejects.toThrow("expected engine 2026.12.25-2");
	});

	test("keeps the printed engine when no installed manifest exists", async () => {
		const root = fakeOmo(prints("omo 5.1.193 (engine: senpi 2026.12.25-2; scheme nodef)"));
		expect(await engineOf(root)).toBe("2026.12.25-2");
	});

	test("refuses an unreadable version line or a launcher that fails", async () => {
		await expect(engineOf(fakeOmo(prints("not a version")))).rejects.toThrow("unreadable version");
		await expect(engineOf(fakeOmo("#!/bin/sh\necho broken >&2\nexit 1\n"))).rejects.toThrow("did not print its version");
	});
});
