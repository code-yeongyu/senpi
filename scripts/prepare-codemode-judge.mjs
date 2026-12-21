#!/usr/bin/env node

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildSync } from "esbuild";

// A separate runtime cannot import the host's embedded entry. Bundle the same source without
// splitting: the npm host's kill-guard.js imports chunks that do not ship in the binary sidecar.
export function prepareCodemodeJudge(directory) {
	const result = buildSync({
		entryPoints: [join(import.meta.dirname, "../packages/coding-agent/src/core/kill-guard/index.ts")],
		bundle: true,
		format: "esm",
		platform: "node",
		target: "node24",
		minify: true,
		write: false,
	});
	writeFileSync(join(directory, "src/kernels/js/kill-guard.mjs"), result.outputFiles[0].contents, { flag: "wx" });
}
