import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

// #9247: cold preparation used to slice almost the entire source once per import.
it("prepares many lazy imports without repeatedly slicing the module around them", () => {
	// Given a large prefix and length-changing replacements before and after the lazy edges.
	const root = mkdtempSync(join(tmpdir(), "senpi-import-edits-"));
	try {
		const source = `#!/usr/bin/env bun
const prefix = "editProbe9247${"x".repeat(64 * 1024)}😀";
import { note } from "./note.cjs";
const optional = [${Array.from({ length: 64 }, (_, i) => `() => import("./missing-${i}.ts")`).join(",")}];
export default async () => {
  const data = await import((await import("./route.ts")).file, { with: { type: "json" } });
  return [prefix.endsWith("😀"), note, optional.length, data.default.answer];
};`;
		writeFileSync(join(root, "extension.ts"), source);
		writeFileSync(join(root, "note.cjs"), 'exports.note = "loaded";');
		writeFileSync(join(root, "route.ts"), 'export const file = "./data.json";');
		writeFileSync(join(root, "data.json"), '{"answer":42}');
		// When Bun imports the fixture, count logical spans, not bytes allocated or elapsed time.
		const importer = fileURLToPath(
			new URL("../../../src/core/extensions/bun-extension-importer.ts", import.meta.url),
		);
		const result = execFileSync(
			"bun",
			[
				"--eval",
				`
import { createBunExtensionImporter } from ${JSON.stringify(importer)};
const loader = createBunExtensionImporter({});
const slice = String.prototype.slice;
let units = 0;
String.prototype.slice = function (...args) {
  const span = slice.apply(this, args);
  if (this.length >= 65536 && this.includes("editProbe9247")) units += span.length;
  return span;
};
let run;
try {
  run = await loader.import("./extension.ts", { default: true });
} finally {
  String.prototype.slice = slice;
}
console.log(JSON.stringify({ units, value: await run() }));`,
			],
			{ cwd: root, encoding: "utf8", timeout: 15_000 },
		);
		// Then the optional imports remain lazy and the slice budget is independent of edge count.
		const { units, value } = JSON.parse(result);
		expect(value).toEqual([true, "loaded", 64, 42]);
		expect(units).toBeLessThanOrEqual(3 * source.length);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
