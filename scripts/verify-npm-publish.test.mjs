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

describe("npm publish registry readback", () => {
	it("fails closed when the registry stays missing or stale through the deadline", async () => {
		await withRegistry((_request, response) => json(response, 404, { error: "not_found" }), async (registry, requests) => {
			await assert.rejects(
				verifyNpmPublish({ packages: [packageName], version, registry, deadlineMs: 35, pollIntervalMs: 5 }),
				/deadline expired/,
			);
			assert.ok(requests.length >= 2, "must poll the real HTTP server before failing");
		});
	});

	it("waits through two stale polls, then succeeds on HTTP 200 plus matching latest", async () => {
		await withRegistry((_request, response, count) => {
			if (count <= 4) return json(response, 200, { "dist-tags": { latest: "old" } });
			return json(response, 200, { version, "dist-tags": { latest: version } });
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
		return json(response, 200, { version, "dist-tags": { latest: version } });
	};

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

	it("wires readback as a separate fail-closed job before finalization", () => {
		const workflow = readFileSync(new URL("../.github/workflows/publish-npm.yml", import.meta.url), "utf8");
		const releaseJob = workflow.match(/  release:[\s\S]*?(?=\n  [a-z-]+:)/)?.[0];
		const readbackJob = workflow.match(/  verify-npm-readback:[\s\S]*?(?=\n  [a-z-]+:)/)?.[0];
		const finalizeJob = workflow.match(/  finalize-github-release:[\s\S]*?(?=\n  [a-z-]+:)/)?.[0];
		assert.ok(releaseJob && readbackJob && finalizeJob, "expected release, readback, and finalize jobs");
		assert.doesNotMatch(releaseJob, /- name: Verify npm registry readback/);
		assert.match(readbackJob, /needs: release/);
		assert.match(readbackJob, /NPM_PUBLISH_GIT_COMMIT="\$\(git rev-parse --verify "refs\/tags\/v\$\{NPM_PUBLISH_VERSION\}\^\{commit\}"\)" node scripts\/verify-npm-publish\.mjs/);
		const timeoutMinutes = Number(readbackJob.match(/timeout-minutes: (\d+)/)?.[1]);
		const deadlineMs = Number(readbackJob.match(/NPM_PUBLISH_READBACK_DEADLINE_MS:.*?(\d+)/)?.[1]);
		assert.equal(timeoutMinutes, 50);
		assert.equal(deadlineMs, 2_700_000);
		assert.ok(timeoutMinutes * 60_000 > deadlineMs, "job timeout must exceed the default readback deadline");
		assert.match(finalizeJob, /needs: \[release, verify-npm-readback\]/);
		assert.match(finalizeJob, /needs\.verify-npm-readback\.result == 'success'/);
	});
});
