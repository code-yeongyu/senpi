#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { CHANGELOGS } from "./release-changelog.mjs";
import { syncPinnedReleaseIntoMain } from "./release-pin.mjs";

const [sha, version] = process.argv.slice(2);
if (!/^[0-9a-f]{40}$/.test(sha ?? "") || !version) {
	throw new Error("usage: node scripts/release-resync.mjs <pinned-sha> <version>");
}

const runCommand = (bin, args) => execFileSync(bin, args, { stdio: "inherit" });
const capture = (bin, args) => execFileSync(bin, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
syncPinnedReleaseIntoMain({
	pinnedSha: sha,
	version,
	changelogs: CHANGELOGS,
	dryRun: false,
	runCommand,
	capture,
	readFile: (file) => readFileSync(file, "utf8"),
	writeFile: (file, text) => writeFileSync(file, text),
	log: (message) => console.log(`[release-resync] ${message}`),
	dryRunLog: () => {},
});
