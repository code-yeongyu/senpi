import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { EXIT_PENDING, waitForShells } from "./shell-availability.mjs";
import { tempDir } from "./shell-package.test-support.mjs";

const COMMIT = "f".repeat(40);
const MINUTE = 60_000;
const packages = ["win32-x64", "win32-arm64"].map((arch) => ({
	arch, name: `@code-yeongyu/senpi-shell-${arch}`, version: "1.2.3", integrity: `sha512-${arch}`, files: {},
}));
const reply = (status, body = {}) => ({ ok: status === 200, status, json: async () => body });
const served = (arch, dist = {}) =>
	reply(200, { dist: { integrity: `sha512-${arch}`, attestations: { provenance: {} }, tarball: `https://registry.test/${arch}.tgz`, ...dist } });
const provenance = (gitCommit) => {
	const payload = Buffer.from(JSON.stringify({ predicate: { buildDefinition: { resolvedDependencies: [{ digest: { gitCommit } }] } } })).toString("base64");
	return reply(200, { attestations: [{ predicateType: "https://slsa.dev/provenance/v1", bundle: { dsseEnvelope: { payload } } }] });
};

/** Wait on a virtual clock. `answer(arch, minute)` is npm's answer for that arch's version at that minute. */
async function wait(answer, { attested = COMMIT, fileFrom = 0 } = {}) {
	let clock = 0;
	const requests = [];
	const fresh = new Set();
	const fetchImpl = async (url, options = {}) => {
		requests.push(options.method ?? "GET");
		if (options.cache === "no-store" && new URL(url).searchParams.has("_senpi_readback")) fresh.add(url);
		if (url.includes(".tgz")) return reply(clock / MINUTE >= fileFrom ? 200 : 404);
		if (url.includes("/-/npm/v1/attestations/")) return provenance(attested);
		if (/\/\?/.test(url)) return reply(200, { "dist-tags": { latest: "1.2.3" } });
		return answer(url.includes("arm64") ? "win32-arm64" : "win32-x64", clock / MINUTE);
	};
	const outcome = await waitForShells({
		packages, gitCommit: COMMIT, deadlineMs: 45 * MINUTE, pollIntervalMs: MINUTE, fetchImpl, log: () => {},
		now: () => clock,
		sleep: async (ms) => { clock += ms; },
	}).catch((error) => ({ error: error.message }));
	assert.equal(fresh.size, requests.length, "every shell lookup bypasses earlier responses");
	assert.ok(requests.every((method) => method === "GET" || method === "HEAD"), "waiting never writes to the registry");
	return { ...outcome, minutes: clock / MINUTE };
}

test("waits through each arch's own scan and returns as soon as both are served", async () => {
	const result = await wait((arch, minute) => (minute >= (arch === "win32-x64" ? 5 : 17) ? served(arch) : reply(404)));
	assert.deepEqual(result, { state: "available", minutes: 17 });
});

test("ends pending at the deadline when an arch stays 404, whether npm holds or blocks it", async () => {
	const result = await wait((arch) => (arch === "win32-x64" ? served(arch) : reply(404)));
	assert.deepEqual(result, { state: "pending", detail: "@code-yeongyu/senpi-shell-win32-arm64@1.2.3: HTTP 404", minutes: 45 });
});

test("a listed version whose file is not served yet is still pending (senpi#9256)", async () => {
	assert.deepEqual(await wait((arch) => served(arch), { fileFrom: 4 }), { state: "available", minutes: 4 });
	const never = await wait((arch) => served(arch), { fileFrom: Infinity });
	assert.equal(never.state, "pending");
	assert.match(never.detail, /win32-x64@1\.2\.3: listed, tarball HTTP 404/);
});

test("waits for the integrity field of a version that npm has just listed", async () => {
	assert.deepEqual(await wait((arch, minute) => minute < 3 ? served(arch, { integrity: undefined }) : served(arch)), { state: "available", minutes: 3 });
});

test("a served version without provenance is still pending", async () => {
	const result = await wait((arch) => served(arch, arch === "win32-x64" ? { attestations: undefined } : {}));
	assert.equal(result.state, "pending");
	assert.match(result.detail, /win32-x64@1\.2\.3: no provenance yet/);
});

test("rides out a registry error, and reports one that lasts as an error instead of pending", async () => {
	assert.deepEqual(await wait((arch, minute) => (minute < 3 ? reply(503) : served(arch))), { state: "available", minutes: 3 });
	const down = await wait((arch) => (arch === "win32-x64" ? reply(503) : reply(404)));
	assert.match(down.error, /the npm registry could not be read: .*win32-x64@1\.2\.3: HTTP 503/);
	const unreachable = await wait(() => { throw new Error("getaddrinfo ENOTFOUND"); });
	assert.match(unreachable.error, /could not be read: .*ENOTFOUND/);
});

test("stops at once when npm serves other bytes or another commit's provenance", async () => {
	const bytes = await wait((arch) => (arch === "win32-arm64" ? served(arch, { integrity: "sha512-other" }) : reply(404)));
	assert.match(bytes.error, /npm serves .*win32-arm64@1\.2\.3 with integrity sha512-other, packed was sha512-win32-arm64/);
	assert.equal(bytes.minutes, 0);
	const commit = await wait((arch) => served(arch), { attested: "0".repeat(40) });
	assert.match(commit.error, /provenance names commit 0{40}/);
});

test("the command exits 0 with the promotion rows, 75 while pending and 1 on an error", (t) => {
	const dir = tempDir(t);
	writeFileSync(join(dir, "packed.jsonl"), packages.map((row) => `${JSON.stringify(row)}\n`).join(""));
	// The real command with its real 45-minute deadline: the preloaded clock jumps past it after the first look.
	writeFileSync(join(dir, "registry.mjs"), `
const row = (arch) => ({ dist: { integrity: "sha512-" + arch, attestations: { provenance: {} }, tarball: "https://registry.test/" + arch + ".tgz" }, "dist-tags": { latest: "1.2.3" } });
let looks = 0;
const realNow = Date.now;
Date.now = () => realNow() + (looks > 0 ? 46 * 60_000 : 0);
globalThis.fetch = async (url) => {
	const status = Number(process.env.STATUS);
	if (status !== 200) looks += 1;
	if (url.includes("/attestations/")) return { ok: true, status: 200, json: async () => (${JSON.stringify({ attestations: [{ predicateType: "https://slsa.dev/provenance/v1", bundle: { dsseEnvelope: { payload: Buffer.from(JSON.stringify({ predicate: { materials: [{ digest: { sha1: COMMIT } }] } })).toString("base64") } } }] })}) };
	return { ok: status === 200, status, json: async () => row(url.includes("arm64") ? "win32-arm64" : "win32-x64") };
};`);
	const run = (status) =>
		spawnSync(process.execPath, ["--import", join(dir, "registry.mjs"), join(import.meta.dirname, "shell-availability.mjs"), "--packed", join(dir, "packed.jsonl"), "--git-commit", COMMIT], {
			encoding: "utf8", env: { ...process.env, STATUS: String(status) },
		});
	const available = run(200);
	assert.equal(available.status, 0, available.stderr);
	assert.match(available.stdout, /\{"arch":"win32-x64","name":"@code-yeongyu\/senpi-shell-win32-x64","version":"1\.2\.3"/);
	const pending = run(404);
	assert.equal(pending.status, EXIT_PENDING, pending.stderr);
	assert.match(pending.stderr, /::error::PENDING: .*Do not publish again\. Re-run the failed job/);
	const down = run(500);
	assert.equal(down.status, 1);
	assert.match(down.stderr, /::error::the npm registry could not be read/);
});
