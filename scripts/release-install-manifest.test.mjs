#!/usr/bin/env node

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

// senpi#9051: the source lock passed validation while the release pair fetched unpublishable names.
it("emits the public npm dependency graph in the GitHub installer assets", (t) => {
	const cwd = mkdtempSync(join(tmpdir(), "senpi-installer-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const workflow = parse(readFileSync(new URL("../.github/workflows/build-binaries.yml", import.meta.url), "utf8"));
	const prepare = workflow.jobs.build.steps.find((step) => step.name === "Prepare GitHub release payload");
	// The public release must package this generator's output, not just check the development lock.
	assert.match(prepare.run, /node scripts\/generate-coding-agent-install-lock\.mjs --release-assets/);
	const generator = fileURLToPath(new URL("./generate-coding-agent-install-lock.mjs", import.meta.url));
	execFileSync(process.execPath, [generator, "--release-assets"], { cwd });
	const read = (file) => JSON.parse(readFileSync(join(cwd, "release-assets", `pi-coding-agent-install-${file}`), "utf8"));
	const installer = read("package.json");
	const { packages, version } = read("package-lock.json");
	assert.deepEqual(packages[""].dependencies, installer.dependencies);
	assert.equal(installer.dependencies["@code-yeongyu/senpi"], version);
	const cli = packages["node_modules/@code-yeongyu/senpi"];
	assert.equal(cli.dependencies["@earendil-works/pi-tui"], `npm:@code-yeongyu/senpi-tui@${version}`);
	const tui = packages["node_modules/@earendil-works/pi-tui"];
	assert.equal(tui.name, "@code-yeongyu/senpi-tui");
	assert.equal(tui.resolved, `https://registry.npmjs.org/@code-yeongyu/senpi-tui/-/senpi-tui-${version}.tgz`);
	for (const name of ["@code-yeongyu/senpi-machine-ops", "@earendil-works/pi-client", "@earendil-works/pi-protocol"]) {
		assert.equal(cli.dependencies[name], undefined);
		assert.equal(packages[`node_modules/${name}`], undefined);
	}
	for (const entry of Object.values(packages)) {
		assert.doesNotMatch(entry.resolved ?? "", /registry\.npmjs\.org\/@earendil-works\/pi-/);
	}
	assert.equal(packages["node_modules/@code-yeongyu/senpi-codemode"].peerDependencies["@code-yeongyu/senpi"], version);
});
