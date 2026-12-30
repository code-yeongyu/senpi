#!/usr/bin/env node

import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { describe, it } from "node:test";
import { readFileSync } from "node:fs";
import { verifyNpmPublish } from "./verify-npm-publish.mjs";

async function withRegistry(responder, test) {
	const requests = [];
	const server = createServer((request, response) => {
		requests.push(request.url);
		responder(request, response, requests.length);
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	try {
		const { port } = server.address();
		return await test(`http://127.0.0.1:${port}`, requests);
	} finally {
		server.close();
		await once(server, "close");
	}
}

const json = (response, status, body) => {
	response.writeHead(status, { "content-type": "application/json" });
	response.end(JSON.stringify(body));
};

const packageName = "@code-yeongyu/senpi";
const version = "2026.12.20-99";
/** Both documents of a listed version in one, naming its file on the registry that answers. */
const listing = (request) => ({
	version,
	"dist-tags": { latest: version },
	dist: { tarball: `http://${request.headers.host}/file.tgz` },
});

describe("npm publish registry readback", () => {
	it("fails closed when the registry stays missing or stale through the deadline", async () => {
		await withRegistry((_request, response) => json(response, 404, { error: "not_found" }), async (registry, requests) => {
			let clock = 0;
			await assert.rejects(
				verifyNpmPublish({ packages: [packageName], version, registry, deadlineMs: 35, pollIntervalMs: 5, now: () => ++clock, sleepImpl: async () => {} }),
				/deadline expired/,
			);
			assert.ok(requests.length >= 2, "must poll the real HTTP server before failing");
		});
	});

	it("waits through two stale polls, then succeeds on HTTP 200 plus matching latest", async () => {
		await withRegistry((request, response, count) => {
			if (count <= 4) return json(response, 200, { "dist-tags": { latest: "old" } });
			return json(response, 200, listing(request));
		}, async (registry, requests) => {
			const result = await verifyNpmPublish({ packages: [packageName], version, registry, deadlineMs: 500, pollIntervalMs: 1 });
			assert.equal(result.version, version);
			assert.ok(result.attempts >= 3, `expected at least three polls, got ${result.attempts}`);
			assert.ok(requests.length >= 6, "must make real version and package metadata requests");
		});
	});

	// senpi#9326: -6 and -7 were published from a run dispatched on main, so their provenance named main's head.
	const tagCommit = "a".repeat(40);
	const provenance = (gitCommit) => ({
		attestations: [{
			predicateType: "https://slsa.dev/provenance/v1",
			bundle: { dsseEnvelope: { payload: Buffer.from(JSON.stringify({ predicate: { buildDefinition: { resolvedDependencies: [{ digest: { gitCommit } }] } } })).toString("base64") } },
		}],
	});
	const served = (attested) => (request, response) => {
		if (request.url.includes("/-/npm/v1/attestations/")) return json(response, 200, provenance(attested));
		return json(response, 200, listing(request));
	};

	it("waits for the tarball of a version that is already listed as latest", async () => {
		let asked = 0;
		await withRegistry((request, response) => {
			if (!request.url.startsWith("/file.tgz")) return json(response, 200, listing(request));
			asked += 1;
			return json(response, asked < 3 ? 404 : 200, {});
		}, async (registry) => {
			const result = await verifyNpmPublish({ packages: [packageName], version, registry, deadlineMs: 5_000, pollIntervalMs: 1 });
			assert.equal(result.attempts, 3);
		});
	});

	it("fails closed when the tarball never appears", async () => {
		await withRegistry((request, response) => json(response, request.url.startsWith("/file.tgz") ? 404 : 200, listing(request)), async (registry) => {
			await assert.rejects(
				verifyNpmPublish({ packages: [packageName], version, registry, deadlineMs: 35, pollIntervalMs: 5 }),
				/listed, tarball HTTP 404/,
			);
		});
	});

	it("waits three minutes for a listed tarball, polling every five seconds", async () => {
		let clock = 0;
		const fetchImpl = async (url) => {
			const reply = (status, body) => ({ ok: status === 200, status, json: async () => body });
			if (url.includes("/file.tgz")) return reply(clock >= 100_000 ? 200 : 404, {});
			return reply(200, listing({ headers: { host: "registry.test" } }));
		};
		const result = await verifyNpmPublish({
			packages: [packageName], version, fetchImpl,
			now: () => clock, sleepImpl: async ms => { clock += ms; }, log: () => {},
			deadlineMs: 180_000, pollIntervalMs: 5_000,
		});
		assert.equal(result.attempts, 21);
		assert.equal(clock, 100_000);
	});

	it("fails after three minutes of tarball 404s with a safe rerun message", async () => {
		let clock = 0;
		const fetchImpl = async (url) => {
			const reply = (status, body) => ({ ok: status === 200, status, json: async () => body });
			if (url.includes("/file.tgz")) return reply(404, {});
			return reply(200, listing({ headers: { host: "registry.test" } }));
		};
		await assert.rejects(
			verifyNpmPublish({
				packages: [packageName], version, fetchImpl,
				now: () => clock, sleepImpl: async ms => { clock += ms; }, log: () => {},
				deadlineMs: 180_000, pollIntervalMs: 5_000,
			}),
			/deadline expired.*Re-run failed jobs safely to resume readback without publishing/i,
		);
		assert.equal(clock, 180_000);
	});

	it("fails when published provenance names a commit other than the release tag's", async () => {
		await withRegistry(served("b".repeat(40)), async (registry) => {
			await assert.rejects(
				verifyNpmPublish({ packages: [packageName], version, gitCommit: tagCommit, registry, deadlineMs: 500, pollIntervalMs: 1 }),
				new RegExp(`provenance names commit b{40}, not the release tag's ${tagCommit}`),
			);
		});
	});

	it("passes when every package's provenance names the release tag's commit", async () => {
		await withRegistry(served(tagCommit), async (registry, requests) => {
			await verifyNpmPublish({ packages: [packageName], version, gitCommit: tagCommit, registry, deadlineMs: 500, pollIntervalMs: 1 });
			assert.ok(requests.some((url) => url.includes("/-/npm/v1/attestations/")), "must read the attestation endpoint");
		});
	});

	// senpi#10065: the hosted comparison reads npm itself and reports the whole publish set.
	it("compares each version's integrity, lists every package and rejects missing or different digests", async () => {
		const other = "@code-yeongyu/senpi-ai";
		const packages = [packageName, other];
		const sri = "sha512-" + Buffer.alloc(64, 1).toString("base64");
		const integrities = { [packageName]: sri, [other]: sri };
		const log = [];
		await withRegistry((request, response) => {
			const entry = listing(request);
			entry.dist.integrity = sri;
			json(response, 200, entry);
		}, async (registry, requests) => {
			const input = { packages, registry, version, integrities, log: message => log.push(message) };
			await verifyNpmPublish(input);
			for (const name of packages) assert.ok(log.some(line => line.includes(name + "@" + version) && line.includes(sri)));
			assert.equal(requests.length, 6);
			await assert.rejects(verifyNpmPublish({ ...input, integrities: { [other]: sri } }), /missing.*integrity/i);
			log.length = 0;
			const different = "sha512-" + Buffer.alloc(64, 2).toString("base64");
			await assert.rejects(verifyNpmPublish({ ...input, integrities: { ...integrities, [packageName]: different } }), /integrity mismatch/);
			for (const name of packages) assert.ok(log.some(line => line.includes(name + "@" + version)));
		});
	});

	// senpi#10065: neither the initial lookup nor an earlier attempt can supply the readback.
	it("rechecks fresh URLs through several 404s, missing integrity and a retry after the deadline", async () => {
		let clock = 0;
		const sri = "sha512-" + Buffer.alloc(64).toString("base64");
		const requests = [];
		const fetchImpl = async (url, options) => {
			requests.push({ url, options });
			const reply = (status, body) => ({ ok: status === 200, status, json: async () => body });
			if (url.includes("/attestations/")) return reply(200, provenance(tagCommit));
			if (url.includes("/file.tgz")) return reply(200);
			if (url.includes("/?")) return reply(200, { "dist-tags": { latest: version } });
			if (clock < 300_000) return reply(404);
			return reply(200, { dist: { integrity: clock === 300_000 ? undefined : sri, tarball: "https://example.org/file.tgz" } });
		};
		const input = {
			packages: [packageName], version, gitCommit: tagCommit, integrities: { [packageName]: sri },
			fetchImpl, now: () => clock, sleepImpl: async ms => { clock += ms; }, log: () => {},
			deadlineMs: 240_000, pollIntervalMs: 60_000,
		};
		await assert.rejects(verifyNpmPublish({ ...input, deadlineMs: 120_000 }), /deadline expired/);
		assert.equal(clock, 120_000);
		assert.equal((await verifyNpmPublish(input)).attempts, 5);
		assert.equal(clock, 360_000);
		await verifyNpmPublish(input);
		assert.equal(new Set(requests.map(r => r.url)).size, requests.length);
		for (const { url, options } of requests) {
			assert.ok(new URL(url).searchParams.has("_senpi_readback"));
			assert.equal(options.cache, "no-store");
			assert.ok(["GET", "HEAD"].includes(options.method ?? "GET"));
		}
	});

	it("allows one short propagation retry, never retries a mismatch", async () => {
		let clock = 0;
		const sri = "sha512-" + Buffer.alloc(64).toString("base64");
		const input = {
			packages: [packageName], version, integrities: { [packageName]: sri }, deadlineMs: 5000, pollIntervalMs: 5000,
			now: () => clock, sleepImpl: async ms => { clock += ms; }, log: () => {},
			fetchImpl: async () => ({ ok: clock > 0, status: clock > 0 ? 200 : 404,
				json: async () => ({ "dist-tags": { latest: version }, dist: { integrity: sri, tarball: "https://example.org/file" } }) }),
		};
		assert.equal((await verifyNpmPublish(input)).attempts, 2);
		await assert.rejects(verifyNpmPublish({ ...input, fetchImpl: async () => ({ ok: false, status: 404 }) }), /deadline/);
		assert.equal(clock, 10000);
		await assert.rejects(verifyNpmPublish({ ...input, integrities: { [packageName]: "sha512-" + Buffer.alloc(64, 1).toString("base64") } }), /integrity mismatch/);
		assert.equal(clock, 10000);
	});

	it("keeps propagation separate from upload and checks integrity before finalization", () => {
		const workflow = readFileSync(new URL("../.github/workflows/publish-npm.yml", import.meta.url), "utf8");
		const releaseJob = workflow.match(/  release:[\s\S]*?(?=\n  [a-z-]+:)/)?.[0];
		const waitJob = workflow.match(/  wait-npm-propagation:[\s\S]*?(?=\n  [a-z-]+:)/)?.[0];
		const readbackJob = workflow.match(/  verify-npm-readback:[\s\S]*?(?=\n  [a-z-]+:)/)?.[0];
		const shellVerifyJob = workflow.match(/  shell-verify:[\s\S]*?(?=\n  [a-z-]+:)/)?.[0];
		const finalizeJob = workflow.match(/  finalize-github-release:[\s\S]*?(?=\n  [a-z-]+:)/)?.[0];
		const compareStep = workflow.match(/      - &compare-npm[\s\S]*?(?=\n      - )/)?.[0];
		assert.ok(releaseJob && readbackJob && shellVerifyJob && finalizeJob && compareStep, "expected release, readback, shell verify, finalize, and shared comparison step");
		assert.doesNotMatch(releaseJob, /- name: Verify npm registry readback/);
		assert.match(waitJob, /needs: \[release, pool\]/);
		assert.match(waitJob, /NPM_PUBLISH_INTEGRITIES: .*needs\.release\.outputs\.integrities/);
		assert.match(waitJob, /--require-integrity/);
		assert.match(readbackJob, /needs: \[release, wait-npm-propagation\]/);
		assert.match(readbackJob, /runs-on: ubuntu-latest/);
		assert.match(readbackJob, /NPM_PUBLISH_INTEGRITIES: .*needs\.release\.outputs\.integrities/);
		assert.match(readbackJob, /--require-integrity/);
		assert.match(readbackJob, /Refuse a skipped npm waiter/);
		assert.doesNotMatch(readbackJob, /needs\.wait-npm-propagation\.result == 'success'/);
		assert.equal(Number(readbackJob.match(/timeout-minutes: (\d+)/)?.[1]), 10);
		assert.match(readbackJob, /NPM_PUBLISH_READBACK_DEADLINE_MS: '180000'/);
		assert.match(readbackJob, /NPM_PUBLISH_READBACK_POLL_INTERVAL_MS: '5000'/);
		assert.match(releaseJob, /integrities: .*steps\.publish\.outputs\.integrities/);
		assert.match(readbackJob, /NPM_PUBLISH_GIT_COMMIT="\$\(git rev-parse --verify "refs\/tags\/v\$\{NPM_PUBLISH_VERSION\}\^\{commit\}"\)" node scripts\/verify-npm-publish\.mjs/);
		const timeoutMinutes = Number(waitJob.match(/timeout-minutes: (\d+)/)?.[1]);
		const deadlineMs = Number(waitJob.match(/NPM_PUBLISH_READBACK_DEADLINE_MS:.*?(\d+)/)?.[1]);
		assert.equal(timeoutMinutes, 50);
		assert.equal(deadlineMs, 2_700_000);
		assert.ok(timeoutMinutes * 60_000 > deadlineMs, "job timeout must exceed the default readback deadline");
		assert.match(finalizeJob, /needs: \[release, wait-npm-propagation\]/);
		assert.match(finalizeJob, /Refuse a skipped npm waiter/);
		assert.doesNotMatch(finalizeJob, /needs\.wait-npm-propagation\.result == 'success'/);
		assert.match(finalizeJob, /\*compare-npm[\s\S]*?steps\.compare\.outcome == 'success'/);
		assert.match(shellVerifyJob, /Refuse a skipped shell waiter/);
		assert.doesNotMatch(shellVerifyJob, /needs\.shell-wait\.result == 'success'/);
		assert.equal(Number(shellVerifyJob.match(/timeout-minutes: (\d+)/)?.[1]), 10);
		assert.match(compareStep, /NPM_PUBLISH_READBACK_DEADLINE_MS: '180000'/);
		assert.match(compareStep, /NPM_PUBLISH_READBACK_POLL_INTERVAL_MS: '5000'/);
		for (const job of [waitJob, readbackJob, finalizeJob]) assert.doesNotMatch(job, /id-token:|npm publish|publish-tarballs/);
	});
});
