#!/usr/bin/env node
// Runs the root's pinned `typescript` compiler: node ../../scripts/tsc.mjs -p tsconfig.build.json
//
// A bare `tsc` is not that compiler: `@typescript/typescript6` (the classic API some checks import) brings typescript
// 6.0.3 along, and its `tsc` takes the name in node_modules/.bin (senpi#9765).

import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const packagePath = createRequire(import.meta.url).resolve("typescript/package.json");

const compiler = join(dirname(packagePath), "bin", "tsc");
const { status, error } = spawnSync(process.execPath, [compiler, ...process.argv.slice(2)], { stdio: "inherit" });
if (error) throw error;
process.exitCode = status ?? 1;
