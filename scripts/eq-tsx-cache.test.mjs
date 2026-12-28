#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const owner = new URL("../.agents/skills/senpi-qa/scenarios/fused-equivalence/cases/support/tsx-cache.mjs", import.meta.url);
const uid = process.geteuid?.() ?? userInfo().username;

for (const existing of [[], [`tsx-${uid}`], [`tsx-cache-${uid}`]]) {
	test(`EQ cleans up a real tsx run, preserving ${existing[0] ?? "no prior cache"}`, (t) => {
		const root = mkdtempSync(join(tmpdir(), "eq-tsx-"));
		t.after(() => rmSync(root, { recursive: true, force: true }));
		for (const name of existing) mkdirSync(join(root, name), { mode: 0o700 });
		const entry = join(root, "fixture.ts");
		writeFileSync(entry, "export const value: number = 42;");
		const script = `
			import { ownTsxCache } from ${JSON.stringify(owner.href)};
			const release = ownTsxCache();
			try {
				const { tsImport } = await import("tsx/esm/api");
				await tsImport(${JSON.stringify(entry)}, import.meta.url);
			} finally {
				release();
			}`;
		execFileSync(process.execPath, ["--input-type=module", "--eval", script], {
			env: { ...process.env, TMPDIR: root, TMP: root, TEMP: root },
		});
		assert.deepEqual(readdirSync(root).sort(), ["fixture.ts", ...existing]);
	});
}
