import { chmodSync, mkdirSync, readFileSync, realpathSync, statSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { materializeRuntimeSnapshot } from "../../src/runtime-snapshot/layout.ts";
import { installVolumeRegistry, runtimeRegistry } from "../../src/runtime-snapshot/location.ts";
import { createFakeInstall, type FakeInstall } from "./fake-install.ts";

const installs: FakeInstall[] = [];
function fixture() {
	const fake = createFakeInstall();
	installs.push(fake);
	return fake;
}
afterEach(() => {
	while (installs.length) installs.pop()?.cleanup();
});

it("keeps the original registry on the same device", () => {
	const { packageDir, agentDir } = fixture();
	expect(runtimeRegistry(packageDir, agentDir)).toBe(join(agentDir, "runtime"));
});

it.runIf(process.getuid !== undefined)(
	"keeps the private install-volume snapshot intact across reinstall (#9254)",
	async () => {
		const fake = fixture();
		const root = installVolumeRegistry(realpathSync(fake.packageDir));
		if (!root) throw new Error("expected a private runtime registry");
		expect(statSync(root).mode & 0o777).toBe(0o700);
		const target = join(root, "build-a");
		await materializeRuntimeSnapshot(fake.packageDir, target, { buildId: "build-a", externals: ["native-ext"] });
		fake.reinstall("build-b", "hoisted");
		expect(readFileSync(join(target, "node_modules/native-ext/prebuilds/native.node"), "utf8")).toBe(
			"native build-a\n",
		);
		expect(readFileSync(join(target, "node_modules/hoisted-ext/index.js"), "utf8")).toContain("build-a");
	},
);

it.runIf(process.getuid !== undefined)("rejects a shared prefix and a redirected registry", () => {
	const { root, packageDir, agentDir } = fixture();
	const prefix = join(root, "global");
	chmodSync(prefix, 0o775);
	expect(installVolumeRegistry(packageDir)).toBeUndefined();
	chmodSync(prefix, 0o755);
	mkdirSync(agentDir, { mode: 0o700 });
	symlinkSync(agentDir, join(prefix, `.senpi-runtime-${process.getuid?.()}`));
	expect(installVolumeRegistry(packageDir)).toBeUndefined();
});
