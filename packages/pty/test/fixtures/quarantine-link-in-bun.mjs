import { execFileSync } from "node:child_process";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { isQuarantinedNativeFile, QUARANTINE_ATTRIBUTE } from "../../src/quarantine.ts";

const dir = process.argv[2];
// A file that changed less than 2 s ago is never remembered, so the new file has to look older.
const now = Date.now;
Date.now = () => now() + 60_000;
mkdirSync(`${dir}/inner`);
mkdirSync(`${dir}/outer`);
writeFileSync(`${dir}/outer/addon.node`, "decoy");
symlinkSync(`${dir}/inner`, `${dir}/outer/link`);

// The system reads this as <dir>/addon.node; dropping `link/..` first would read the decoy.
const route = `${dir}/outer/link/../addon.node`;
const answers = [isQuarantinedNativeFile(route)];
execFileSync("/usr/bin/xattr", ["-w", QUARANTINE_ATTRIBUTE, "0081;00000000;test;", route]);
answers.push(isQuarantinedNativeFile(route));
process.stdout.write(JSON.stringify(answers));
