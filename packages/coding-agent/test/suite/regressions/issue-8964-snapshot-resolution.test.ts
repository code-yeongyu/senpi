import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createSnapshotFileCopier } from "../../../src/runtime-snapshot/file-copier.ts";
import { materializeRuntimeSnapshot } from "../../../src/runtime-snapshot/layout.ts";
import { createFakeInstall, type FakeInstall } from "../../runtime-snapshot/fake-install.ts";

// senpi#8964: planning may share dependency metadata only until it starts copying files.
let install: FakeInstall;
const manifest = { buildId: "build-a", externals: ["native-ext", "hoisted-ext", "absent-optional"] };

beforeEach(() => {
	install = createFakeInstall();
});

afterEach(() => {
	install.cleanup();
});

it("parses one manifest for discovery, placement and filtering even when several packages share a peer", async () => {
	const modules = join(install.packageDir, "node_modules");
	const shared = join(modules, "native-helper");
	const helper = JSON.stringify({ name: "native-helper", main: "docs/index.js" });
	writeFileSync(join(shared, "package.json"), helper);
	mkdirSync(join(shared, "docs"));
	writeFileSync(join(shared, "docs/index.js"), "export default 42;");
	for (const name of ["nested-dep", "skill-pkg"]) {
		writeFileSync(
			join(modules, name, "package.json"),
			JSON.stringify({
				name,
				peerDependencies: { "native-helper": "*" },
				optionalDependencies: { "absent-optional": "*" },
			}),
		);
	}
	const target = join(install.root, "snapshot");
	const parsed = vi.spyOn(JSON, "parse");
	try {
		await materializeRuntimeSnapshot(install.packageDir, target, manifest);
		expect(parsed.mock.calls.filter(([text]) => text === helper)).toHaveLength(1);
	} finally {
		parsed.mockRestore();
	}
	expect(readFileSync(join(target, "node_modules/native-helper/docs/index.js"), "utf8")).toBe("export default 42;");
	expect(existsSync(join(target, "node_modules/absent-optional"))).toBe(false);
});

it("rejects an external that resolves to a different package after planning and removes the staging tree", async () => {
	const target = join(install.agentDir, "snapshot");
	const copier = createSnapshotFileCopier();
	let changed = false;
	const attempt = materializeRuntimeSnapshot(install.packageDir, target, manifest, {
		mode: copier.mode,
		async copy(source, dest) {
			if (!changed) {
				changed = true;
				const nested = join(install.packageDir, "node_modules/hoisted-ext");
				mkdirSync(nested);
				writeFileSync(join(nested, "package.json"), JSON.stringify({ name: "hoisted-ext", version: "new" }));
			}
			await copier.copy(source, dest);
		},
	});
	await expect(attempt).rejects.toThrow("runtime snapshot resolves hoisted-ext differently from the install");
	expect(readdirSync(install.agentDir)).toEqual([]);
});

it("resolves a previously absent optional package and new dependency layout on the next build", async () => {
	const first = join(install.root, "first");
	await materializeRuntimeSnapshot(install.packageDir, first, manifest);
	install.reinstall("build-b", "hoisted");
	const modules = join(install.root, "global/node_modules");
	const added = join(modules, "absent-optional");
	mkdirSync(added);
	writeFileSync(join(added, "package.json"), JSON.stringify({ name: "absent-optional", version: "build-b" }));
	writeFileSync(
		join(modules, "nested-dep/package.json"),
		JSON.stringify({ name: "nested-dep", optionalDependencies: { "absent-optional": "*" } }),
	);
	const next = join(install.root, "second");
	await materializeRuntimeSnapshot(install.packageDir, next, { buildId: "build-b", externals: ["native-ext"] });
	expect(existsSync(join(first, "node_modules/absent-optional"))).toBe(false);
	expect(readFileSync(join(next, "node_modules/absent-optional/package.json"), "utf8")).toContain("build-b");
	expect(readFileSync(join(next, "node_modules/native-ext/index.js"), "utf8")).toContain("build-b");
});

it("follows a sibling alias twice but never descends back into the package through a cycle", async () => {
	const root = join(install.packageDir, "node_modules/nested-dep");
	const assets = join(root, "assets");
	mkdirSync(assets);
	writeFileSync(join(assets, "item"), "payload");
	symlinkSync(root, join(assets, "back"), "junction");
	symlinkSync(assets, join(root, "alias"), "junction");
	const target = join(install.root, "snapshot");
	await materializeRuntimeSnapshot(install.packageDir, target, manifest);
	for (const name of ["assets", "alias"]) {
		const dest = join(target, "node_modules/nested-dep", name);
		expect(lstatSync(dest).isSymbolicLink()).toBe(false);
		expect(readdirSync(dest)).toEqual(["item"]);
		expect(readFileSync(join(dest, "item"), "utf8")).toBe("payload");
	}
});

it("resolves a linked install through its launch path and each dependency through its real directory", async () => {
	const modules = join(install.root, "linked", "node_modules");
	const alias = join(modules, "senpi");
	const other = join(modules, "hoisted-ext");
	mkdirSync(other, { recursive: true });
	symlinkSync(install.packageDir, alias, "junction");
	writeFileSync(join(other, "package.json"), JSON.stringify({ name: "hoisted-ext", version: "linked" }));
	const nested = join(install.packageDir, "node_modules/nested-dep");
	writeFileSync(join(nested, "package.json"), JSON.stringify({ dependencies: { "hoisted-ext": "*" } }));

	const target = join(install.root, "snapshot");
	await materializeRuntimeSnapshot(alias, target, manifest);
	expect(readFileSync(join(target, "node_modules/hoisted-ext/package.json"), "utf8")).toContain("linked");
	const child = join(target, "node_modules/nested-dep/node_modules/hoisted-ext/package.json");
	expect(readFileSync(child, "utf8")).toContain("build-a");
});

it("places dependencies reached only through an external without hoisting its private packages", async () => {
	const extra = join(install.packageDir, "node_modules/bundle-only");
	const nested = join(extra, "node_modules/private-child");
	mkdirSync(nested, { recursive: true });
	writeFileSync(join(extra, "package.json"), JSON.stringify({ optionalDependencies: { "private-child": "*" } }));
	writeFileSync(join(nested, "package.json"), JSON.stringify({ peerDependencies: { "native-ext": "*" } }));
	writeFileSync(join(nested, "index.js"), "export default 13;");
	const target = join(install.root, "snapshot");
	await materializeRuntimeSnapshot(install.packageDir, target, {
		...manifest,
		externals: [...manifest.externals, "bundle-only"],
	});
	const child = join(target, "node_modules/bundle-only/node_modules/private-child");
	expect(readFileSync(join(child, "index.js"), "utf8")).toBe("export default 13;");
	expect(existsSync(join(target, "node_modules/private-child"))).toBe(false);
	expect(existsSync(join(child, "node_modules/native-ext"))).toBe(false);
});
