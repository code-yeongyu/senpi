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

	it("wires the gate before finalization and makes finalization require release success", () => {
		const workflow = readFileSync(new URL("../.github/workflows/publish-npm.yml", import.meta.url), "utf8");
		const publish = workflow.indexOf("- name: Publish prepared version");
		const gate = workflow.indexOf("- name: Verify npm registry readback");
		const finalize = workflow.indexOf("finalize-github-release:");
		assert.ok(publish >= 0 && gate > publish && finalize > gate, "registry gate must follow publish and precede finalization");
		const finalizeJob = workflow.match(/  finalize-github-release:[\s\S]*?(?=\n  [a-z-]+:)/)?.[0];
		assert.ok(finalizeJob, "expected finalize-github-release job");
		assert.match(finalizeJob, /needs: release/);
		assert.match(finalizeJob, /needs\.release\.result == 'success'/);
		assert.match(workflow.slice(gate, finalize), /node scripts\/verify-npm-publish\.mjs/);
	});
});
