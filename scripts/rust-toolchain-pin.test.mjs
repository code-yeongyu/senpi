#!/usr/bin/env node

// senpi#9621: CI followed the newest stable Rust, so a Rust release turned main red and stopped an npm publish without
// a change of ours. The version is exact, and every workflow that installs a toolchain takes it from rust-toolchain.toml.

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { it } from "node:test";

const root = new URL("../", import.meta.url);
const workflows = new URL(".github/workflows/", root);

it("names one exact Rust version", () => {
	const toml = readFileSync(new URL("rust-toolchain.toml", root), "utf8");
	assert.match(toml, /^channel = "\d+\.\d+\.\d+"$/m);
});

it("installs no toolchain by a floating name in any workflow", () => {
	const floating = readdirSync(workflows)
		.filter((file) => /\.ya?ml$/.test(file))
		.flatMap((file) =>
			readFileSync(new URL(file, workflows), "utf8")
				.split("\n")
				.filter((line) => /rustup (toolchain install|default)\s+["']?(stable|beta|nightly)\b/.test(line))
				.map((line) => `${file}: ${line.trim()}`),
		);
	assert.deepEqual(floating, []);
});
