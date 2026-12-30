#!/usr/bin/env node

// Wait until npm serves both published Windows shell packages; it never publishes:
//   node scripts/shell-availability.mjs --packed <shell-pack.mjs output> --git-commit <dispatched commit>
// npm scans a new version before it is installable and answers 404 until then, also while the version is held for a
// manual review or blocked, so a 404 means "pending" and never "not published" (scanPasses, scanHolds and scanBlocks
// in specs/tla/shell-pin-chain.tla.ts).
// Exit 0: both available with the packed integrity and provenance. Exit 75: still pending at the deadline; run this
// again. Exit 1: npm serves other bytes, or the registry could not be read.

import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { isMainScript } from "./shell-pin.mjs";
import { fetchReadback, fileStatus, verifyNpmPublish } from "./verify-npm-publish.mjs";

const REGISTRY = "https://registry.npmjs.org";
const DEADLINE_MS = 45 * 60 * 1000;
const POLL_INTERVAL_MS = 15 * 1000;
export const EXIT_PENDING = 75;

/** One look at one package: `{state: "available" | "pending" | "unreadable", detail}`; throws when npm serves other bytes. */
async function readPackage({ name, version, integrity }, fetchImpl) {
	const spec = `${name}@${version}`;
	const unreadable = (reason) => ({ state: "unreadable", detail: `${spec}: ${reason}` });
	let dist;
	let file;
	try {
		const response = await fetchReadback(fetchImpl, `${REGISTRY}/${encodeURIComponent(name)}/${version}`);
		if (response.status === 404) return { state: "pending", detail: `${spec}: HTTP 404` };
		if (!response.ok) return unreadable(`HTTP ${response.status}`);
		({ dist } = await response.json());
		if (!dist?.integrity) return { state: "pending", detail: `${spec}: no integrity yet` };
		if (dist.integrity === integrity) file = await fileStatus(fetchImpl, dist.tarball);
	} catch (error) {
		return unreadable(error.message);
	}
	if (dist?.integrity !== integrity) throw new Error(`npm serves ${spec} with integrity ${dist?.integrity}, packed was ${integrity}`);
	if (!dist.attestations?.provenance) return { state: "pending", detail: `${spec}: no provenance yet` };
	if (file !== 200) return { state: "pending", detail: `${spec}: listed, tarball HTTP ${file}` };
	return { state: "available", detail: spec };
}

/** Returns `{state: "available"}` or `{state: "pending", detail}`; throws on other bytes or an unreadable registry. */
export async function waitForShells({
	packages, gitCommit, deadlineMs = DEADLINE_MS, pollIntervalMs = POLL_INTERVAL_MS, fetchImpl = fetch, now = Date.now, sleep = delay, log = console.log,
}) {
	const started = now();
	const remaining = () => Math.max(0, deadlineMs - (now() - started));
	for (let attempt = 1; ; attempt += 1) {
		const seen = await Promise.all(packages.map((pkg) => readPackage(pkg, fetchImpl)));
		const waiting = seen.filter(({ state }) => state !== "available");
		if (waiting.length === 0) break;
		const detail = waiting.map((entry) => entry.detail).join("; ");
		if (remaining() === 0) {
			if (waiting.some(({ state }) => state === "unreadable")) throw new Error(`the npm registry could not be read: ${detail}`);
			return { state: "pending", detail };
		}
		log(`poll ${attempt}: ${detail}`);
		await sleep(Math.min(pollIntervalMs, remaining()));
	}
	await verifyNpmPublish({
		packages: packages.map(({ name }) => name), version: packages[0].version, gitCommit, deadlineMs: remaining(), pollIntervalMs, fetchImpl, now, sleepImpl: sleep, log,
	});
	return { state: "available" };
}

async function main(argv) {
	const valueOf = (flag) => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined);
	const packed = valueOf("--packed");
	const gitCommit = valueOf("--git-commit");
	if (!packed || !gitCommit) throw new Error("usage: node scripts/shell-availability.mjs --packed <file> --git-commit <commit>");
	const packages = readFileSync(packed, "utf8").trim().split("\n").map((line) => JSON.parse(line));
	const { state, detail } = await waitForShells({ packages, gitCommit });
	if (state === "available") {
		for (const { arch, name, version, integrity, files } of packages) console.log(JSON.stringify({ arch, name, version, integrity, files }));
		return;
	}
	console.error(
		`::error::PENDING: npm accepted the publish but does not serve it yet (${detail}). Do not publish again. Re-run the failed job of this run to keep waiting. npm does not say here whether a version is scanning, held or blocked; the package page and npm's mail to the maintainers do. A blocked arch abandons the version.`,
	);
	process.exitCode = EXIT_PENDING;
}

if (isMainScript(import.meta.url)) {
	main(process.argv.slice(2)).catch((error) => {
		console.error(`::error::${error.message}`);
		process.exitCode = 1;
	});
}
