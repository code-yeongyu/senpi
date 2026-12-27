// senpi#6511, #8193. The fake CLI alone owns the rotating grant. All files and logins are synthetic.
import { once } from "node:events";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import {
	overrideAuthLaneBoundary,
	queryWithAuthLane,
	resetAuthLaneBoundary,
} from "../../../src/core/extensions/builtin/anthropic-subscription/auth-lane.ts";
import type { SDKMessage, SdkQuery } from "../../../src/core/extensions/builtin/anthropic-subscription/sdk-boundary.ts";
import { decideNativeContinuity } from "../../../src/core/extensions/builtin/anthropic-subscription/session-continuity.ts";
import {
	linkedAccount,
	NOW,
	ownerAccount,
	ownLogin,
	removeLinkedFixtures,
} from "../../support/linked-claude-cli-fixture.ts";

afterEach(() => {
	resetAuthLaneBoundary();
	removeLinkedFixtures();
});

const lifetime = 8 * 60 * 60 * 1000;

function login(generation: number, now: number) {
	return { accessToken: "access-" + generation, refreshToken: "grant-" + generation, expiresAt: now + lifetime };
}

function persist(dir: string, pair: ReturnType<typeof login>) {
	const path = join(dir, ".credentials.json");
	writeFileSync(path + ".tmp", JSON.stringify({ claudeAiOauth: pair }), { mode: 0o600 });
	renameSync(path + ".tmp", path);
}

function stored(dir: string): ReturnType<typeof login> {
	return JSON.parse(readFileSync(join(dir, ".credentials.json"), "utf8")).claudeAiOauth;
}

async function turn(query: SdkQuery, onAttempt?: () => void) {
	let digest: string | undefined;
	let injected: string | undefined;
	for await (const _ of queryWithAuthLane({
		prompt: "hello",
		query,
		buildOptions: () => ({ model: "claude-test" }),
		providerSettings: {},
		createAttempt(auth) {
			onAttempt?.();
			digest = auth.credentialDigest;
			injected = auth.options.env?.CLAUDE_CODE_OAUTH_TOKEN;
			return {
				messages: (async function* () {
					yield { type: "result", subtype: "success", result: "ok" } as SDKMessage;
				})(),
				discard() {},
			};
		},
	})) {
		// Drain the turn.
	}
	if (!digest) throw new Error("no managed attempt");
	return { digest, injected };
}

const noRefresh: SdkQuery = () => {
	throw new Error("unexpected refresh");
};

it("reattaches the existing thread when a different login replaces the same account dir", async () => {
	const { ownerSeat } = ownerAccount();
	persist(ownerSeat, login(0, NOW));
	const first = await turn(noRefresh);
	expect(first.injected).toBeUndefined();
	expect(await turn(noRefresh)).toEqual(first);
	persist(ownerSeat, login(1, NOW));
	const next = await turn(noRefresh);
	expect(next.injected).toBeUndefined();
	const fingerprint = { systemPromptHash: "prompt", toolsetHash: "tools" };
	const identity = { accountName: "owner", modelId: "claude-test" };
	expect(
		decideNativeContinuity({
			entry: {
				...identity,
				...fingerprint,
				sdkSessionId: "original",
				sentCount: 2,
				sentHashes: ["a", "b"],
				lastAssistantUuid: "b",
				assistantUuidByIndex: new Map([[2, "b"]]),
				pendingForkReason: null,
				credentialDigest: first.digest,
			},
			binding: undefined,
			...identity,
			currentHashes: ["a", "b", "c"],
			fingerprint,
			transcriptAvailable: true,
			crossAccountResumeSupported: true,
			credentialDigest: next.digest,
		}),
	).toMatchObject({ kind: "reattach", sdkSessionId: "original", reason: "credential_refreshed" });
});

it.each(["owner", "linked"])(
	"retries the %s login replaced between selection and rejection without blocking its successor",
	async (lane) => {
		const { ownerSeat } = lane === "linked" ? linkedAccount({ seat: "dir" }) : ownerAccount();
		persist(ownerSeat, login(0, NOW));
		let attempts = 0;
		const accepted = await turn(noRefresh, () => {
			if (++attempts === 1) {
				persist(ownerSeat, login(1, NOW));
				throw new Error(
					"Failed to authenticate. API Error: 401 OAuth access token has been revoked. (authentication_failed)",
				);
			}
		});
		expect(attempts).toBe(2);
		expect(await turn(noRefresh)).toEqual(accepted);
	},
);

it.each(["owner", "linked"])(
	"renews the %s login before a slow request crosses expiry, twice in one day",
	async (lane) => {
		const { ownerSeat } = lane === "linked" ? linkedAccount({ seat: "dir" }) : ownerAccount();
		let now = NOW;
		overrideAuthLaneBoundary({ now: () => now });
		let current = login(0, now);
		persist(ownerSeat, current);
		const exchanges: string[] = [];
		const server = createServer(async (request, response) => {
			let body = "";
			for await (const chunk of request) body += chunk;
			const fields = new URLSearchParams(body);
			if (request.url === "/messages") {
				const valid = fields.get("access") === current.accessToken && now + 61_000 < current.expiresAt;
				response.writeHead(valid ? 200 : 401).end();
				return;
			}
			const grant = fields.get("refresh_token") ?? "";
			exchanges.push(grant);
			if (grant !== current.refreshToken) {
				response.writeHead(400).end("invalid_grant");
				return;
			}
			current = login(exchanges.length, now);
			response.end(JSON.stringify(current));
		});
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		try {
			const address = server.address();
			if (!address || typeof address === "string") throw new Error("missing port");
			const endpoint = "http://127.0.0.1:" + address.port;
			const query: SdkQuery = ({ options }) =>
				({
					initializationResult: async () => ({ account: ownLogin }),
					async *[Symbol.asyncIterator]() {
						const dir = options?.env?.CLAUDE_CONFIG_DIR;
						if (dir !== ownerSeat) throw new Error("wrong store");
						const response = await fetch(endpoint, {
							method: "POST",
							body: new URLSearchParams({ refresh_token: stored(dir).refreshToken }),
						});
						if (!response.ok) throw new Error("invalid_grant");
						persist(dir, await response.json());
						yield { type: "result", subtype: "success", result: "ok" };
					},
					close() {},
				}) as unknown as ReturnType<SdkQuery>;
			let previous = await turn(query);
			for (let generation = 1; generation <= 2; generation++) {
				now = current.expiresAt - 60_000;
				const attempts = await Promise.all([turn(query), turn(query)]);
				// The service checks the request 61 seconds after the client chose its credential.
				const selected = attempts[0]?.injected ?? stored(ownerSeat).accessToken;
				const reply = await fetch(endpoint + "/messages", {
					method: "POST",
					body: new URLSearchParams({ access: selected }),
				});
				expect(reply.status).toBe(200);
				expect(attempts[0]).toEqual(attempts[1]);
				expect(attempts[0]?.digest).not.toBe(previous.digest);
				expect(attempts[0]?.injected).toBe(lane === "linked" ? current.accessToken : undefined);
				expect(stored(ownerSeat)).toEqual(login(generation, now));
				previous = await turn(query);
			}
			expect(exchanges).toEqual(["grant-0", "grant-1"]);
		} finally {
			server.close();
			server.closeAllConnections();
		}
	},
);

it("does not start work with an expired login when the CLI did not save a replacement", async () => {
	const { ownerSeat } = ownerAccount();
	persist(ownerSeat, login(0, NOW - lifetime));
	let sent = false;
	await expect(
		turn(
			() => {
				throw new Error("OAuth session expired and could not be refreshed");
			},
			() => {
				sent = true;
			},
		),
	).rejects.toThrow(/expired/);
	expect(sent).toBe(false);
});
