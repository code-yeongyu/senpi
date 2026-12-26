#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, realpathSync, rmSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { oxlintLines, PORTS, parityFixtureRoot, verdictsPath } from "./oxlint-biome-parity.mjs";

const root = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const verdicts = JSON.parse(readFileSync(verdictsPath, "utf8"));

describe("the parity fixture tree", () => {
	it("lives outside the repository, so no source scan can meet it", () => {
		const dir = parityFixtureRoot();
		try {
			assert.ok(relative(realpathSync(root), dir).startsWith(".."), dir);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

it("rejects attempts to regenerate the historical verdicts", () => {
	const result = spawnSync(process.execPath, [join(root, "scripts/oxlint-biome-parity.mjs"), "--update"], { encoding: "utf8" });
	assert.equal(result.status, 1);
	assert.match(result.stderr, /historical parity verdicts are read-only/);
	assert.deepEqual(JSON.parse(readFileSync(verdictsPath, "utf8")), verdicts);
});

describe("rules ported to oxlint flag exactly what Biome 2.5.14 flags", () => {
	it("records a Biome verdict for every ported rule", () => {
		assert.equal(verdicts.biome, "@biomejs/biome@2.5.14");
		assert.deepEqual(Object.keys(verdicts.rules).sort(), Object.keys(PORTS).sort());
	});

	for (const [rule, port] of Object.entries(PORTS)) {
		it(`${rule} flags the same corpus lines as Biome`, () => {
			assert.deepEqual(oxlintLines(rule, port.corpus), verdicts.rules[rule]);
		});
	}
});

describe("oxlint configuration", () => {
	it("enables no type-aware rule, because lint runs without --type-aware and would skip it silently", () => {
		const run = (args) => {
			const result = spawnSync("bun", ["lint", "--no-script", ...args], { cwd: root, encoding: "utf8", maxBuffer: 8 * 1024 * 1024, shell: process.platform === "win32" });
			assert.equal(result.status, 0, result.stderr);
			return JSON.parse(result.stdout);
		};
		const typeAware = new Set(
			run(["--rules", "-f", "json"])
				.filter((rule) => rule.type_aware)
				.map((rule) => `${rule.scope}/${rule.value}`),
		);
		assert.ok(typeAware.size > 0, "oxlint --rules must list its type-aware rules");
		const level = (setting) => (Array.isArray(setting) ? setting[0] : setting);
		const enabled = Object.entries(run(["--print-config"]).rules)
			.filter(([name, setting]) => typeAware.has(name) && !["off", "allow", 0].includes(level(setting)))
			.map(([name]) => name);
		assert.deepEqual(enabled, []);
	});
});
