// senpi#8604: the owner and linked engines must agree on a single refresh owner across process boundaries.
import { execFile } from "node:child_process";
import { once } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, expect, it } from "vitest";
import { resetAuthLaneBoundary } from "../../../src/core/extensions/builtin/anthropic-subscription/auth-lane.ts";
import { NOW, ownerAccount, removeLinkedFixtures } from "../../support/linked-claude-cli-fixture.ts";

const run = promisify(execFile);
const worker = fileURLToPath(new URL("./fixtures/issue-8604-claude-refresh-worker.ts", import.meta.url));
const root = fileURLToPath(new URL("../../../../..", import.meta.url));

afterEach(() => {
	resetAuthLaneBoundary();
	removeLinkedFixtures();
});

it("exchanges one stale grant across six processes and reuses the renewed login in all six", async () => {
	const { ownerSeat } = ownerAccount();
	const file = join(ownerSeat, ".credentials.json");
	const stale = { accessToken: "old", refreshToken: "single-use", expiresAt: NOW - 1 };
	const renewed = { accessToken: "renewed", refreshToken: "next", expiresAt: NOW + 8 * 3_600_000 };
	writeFileSync(file, JSON.stringify({ claudeAiOauth: stale }), { mode: 0o600 });
	const roles = ["owner", "linked", "owner", "linked", "owner", "linked"];
	const exchanges: string[] = [];
	let waiting = 0;
	// Each worker reports either its first lock contention or an exchange. Keep the login stale
	// until all six are inside the race, even when one process starts much faster than the rest.
	const barrier = Promise.withResolvers<void>();
	const server = createServer(async (request, response) => {
		const exchange = request.url === "/exchange";
		let grant = "";
		if (exchange) {
			for await (const chunk of request) grant += chunk;
			exchanges.push(grant);
		} else waiting++;
		const accepted = exchanges.length === 1 && grant === stale.refreshToken;
		if (waiting + exchanges.length === roles.length) barrier.resolve();
		await barrier.promise;
		if (!exchange) response.end();
		else if (accepted) response.end(JSON.stringify(renewed));
		else response.writeHead(400).end("invalid_grant");
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	try {
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("missing port");
		const endpoint = "http://127.0.0.1:" + address.port;
		const results = await Promise.allSettled(
			roles.map((role) =>
				run(
					"bun",
					["--tsconfig-override", join(root, "tsconfig.json"), worker, ownerSeat, endpoint, role, String(NOW)],
					{
						cwd: root,
						env: {
							PATH: process.env.PATH,
							TMPDIR: process.env.TMPDIR,
							BUN_RUNTIME_TRANSPILER_CACHE_PATH: process.env.BUN_RUNTIME_TRANSPILER_CACHE_PATH,
						},
						timeout: 20_000,
					},
				),
			),
		);
		expect(exchanges).toEqual([stale.refreshToken]);
		expect(waiting).toBe(5);
		const digests = results.map((result) => {
			if (result.status === "rejected") throw result.reason;
			return result.value.stdout.trim();
		});
		expect(new Set(digests).size).toBe(1);
		expect(digests[0]).toMatch(/^[a-f0-9]{64}$/);
		expect(JSON.parse(readFileSync(file, "utf8")).claudeAiOauth).toEqual(renewed);
	} finally {
		barrier.resolve();
		server.close();
		server.closeAllConnections();
	}
});
