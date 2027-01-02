import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

const root = join(import.meta.dirname, "..");
const readJson = (path) => JSON.parse(readFileSync(join(root, path), "utf8"));

describe("the compiler of the published files (senpi#9765)", () => {
	it("is the typescript version the root pins", () => {
		const { status, stdout, stderr } = spawnSync(process.execPath, [join(root, "scripts/tsc.mjs"), "--version"], {
			encoding: "utf8",
		});
		assert.equal(status, 0, stderr);
		assert.equal(stdout.trim(), `Version ${readJson("package.json").devDependencies.typescript}`);
	});

	it("answers with the compiler's exit code", () => {
		const run = spawnSync(process.execPath, [join(root, "scripts/tsc.mjs"), "-p", "no-such-tsconfig.json"]);
		assert.notEqual(run.status, 0);
	});

	it("is the one every workspace script starts", () => {
		const workspaces = Object.keys(readJson("package-lock.json").packages).filter((path) => path.startsWith("packages/"));
		assert.ok(workspaces.length > 10);
		const bare = workspaces
			.filter((path) => !path.includes("node_modules"))
			.flatMap((path) => Object.entries(readJson(join(path, "package.json")).scripts ?? {}).map(([name, run]) => [path, name, run]))
			.filter(([, , run]) => /(^|&& |npx )(tsc|tsgo)( |$)/.test(run));
		assert.deepEqual(bare, []);
	});
});
