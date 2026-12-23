/**
 * senpi#6361: on macOS the claude CLI keeps an account's login in the Keychain, so a usage poll that read only the
 * credential file never asked for a macOS account's limits. A missing file now falls back to the Keychain item, read
 * only. `security` is faked below the real reader and every token is a dummy string: no test touches a real Keychain.
 */
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Credential, CredentialStore } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { accountDirFor } from "../../../src/core/extensions/builtin/anthropic-subscription/claude-cli-account-dir.ts";
import { readClaudeCliKeychainToken } from "../../../src/core/extensions/builtin/anthropic-subscription/claude-cli-keychain.ts";
import { SubscriptionLimitStore, TOKEN_EXPIRED } from "../../../src/core/subscription-limits/limit-store.ts";
import { listPollAccounts } from "../../../src/core/subscription-limits/usage-accounts.ts";
import { readUsageCache } from "../../../src/core/subscription-limits/usage-cache.ts";
import { startSubscriptionUsagePolling, UsagePoller } from "../../../src/core/subscription-limits/usage-poller.ts";

const PROVIDER = "anthropic-subscription";
const NOW = 1_800_000_000_000;
const INTERVAL_MS = 300_000;
const HOUR_MS = 3_600_000;
const DIR_ID = "a".repeat(32);
const PAYLOAD = { limits: [{ kind: "session", percent: 41 }] };
const CREDENTIAL = {
	type: "oauth",
	access: "claude-sdk-oauth-managed",
	refresh: "claude-sdk-oauth-managed",
	expires: 4_102_444_800_000,
	accounts: [{ name: "my", source: "login", store: "claude-cli", dirId: DIR_ID }],
} as Credential;

const login = (accessToken: string, expiresAt: number) =>
	JSON.stringify({ claudeAiOauth: { accessToken, refreshToken: "dummy-refresh", expiresAt } });
const securityError = (code: number, stderr: string) =>
	Object.assign(new Error(`security exited ${code}`), { code, stderr });

/** The fake `security`: what the existence check and the `-w` secret read answer. */
const security = {
	platform: "darwin" as NodeJS.Platform,
	item: "" as string | Error,
	secret: "" as string | Error,
	calls: [] as (readonly string[])[],
};
const readKeychain = (configDir: string, now: number) =>
	readClaudeCliKeychainToken(configDir, now, {
		platform: security.platform,
		user: () => "owner",
		run: async (args) => {
			security.calls.push(args);
			const answer = args.includes("-w") ? security.secret : security.item;
			if (answer instanceof Error) throw answer;
			return answer;
		},
	});

const cleanups: Array<() => void> = [];
beforeEach(() => {
	security.platform = "darwin";
	security.item = 'keychain: "login.keychain-db"';
	security.secret = login("dummy-keychain-access", NOW + HOUR_MS);
	security.calls.length = 0;
});
afterEach(() => {
	for (const cleanup of cleanups.splice(0)) cleanup();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

function agentDirWith(credentialFile?: string): string {
	const agentDir = mkdtempSync(join(tmpdir(), "senpi-6361-"));
	cleanups.push(() => rmSync(agentDir, { recursive: true, force: true }));
	const accountDir = accountDirFor(agentDir, DIR_ID);
	mkdirSync(accountDir, { recursive: true });
	if (credentialFile !== undefined) writeFileSync(join(accountDir, ".credentials.json"), credentialFile);
	return agentDir;
}

function pollerFor(agentDir: string) {
	const clock = { now: NOW };
	const requests: (string | undefined)[] = [];
	const store = new SubscriptionLimitStore();
	const cachePath = join(agentDir, "subscription-usage.json");
	const credentials: CredentialStore = {
		read: async (providerId) => (providerId === PROVIDER ? CREDENTIAL : undefined),
		list: async () => [],
		modify: async () => CREDENTIAL,
		delete: async () => {},
	};
	const poller = new UsagePoller({
		store,
		cachePath,
		listAccounts: () =>
			listPollAccounts({
				store: credentials,
				env: () => undefined,
				now: () => clock.now,
				agentDir,
				readClaudeCliKeychain: readKeychain,
			}),
		fetch: async (_url, headers) => {
			requests.push(headers.Authorization);
			return PAYLOAD;
		},
		now: () => clock.now,
	});
	return { poller, clock, requests, store, cachePath };
}

describe("the usage poll of a claude CLI account on macOS (senpi#6361)", () => {
	it("asks with the Keychain token when there is no credential file, once per due poll, and keeps the token nowhere", async () => {
		const { poller, clock, requests, store, cachePath } = pollerFor(agentDirWith());

		await poller.pollOnce();
		clock.now = NOW + INTERVAL_MS - 1;
		await poller.pollOnce();

		expect(requests).toEqual(["Bearer dummy-keychain-access"]);
		expect(security.calls.map((args) => args.includes("-w"))).toEqual([false, true]);

		clock.now = NOW + INTERVAL_MS;
		await poller.pollOnce();

		expect(requests).toHaveLength(2);
		expect(security.calls).toHaveLength(4);
		expect(store.snapshot()).toEqual([
			expect.objectContaining({ account: "my", windows: [expect.objectContaining({ usedPercent: 41 })] }),
		]);
		expect(readFileSync(cachePath, "utf8") + JSON.stringify(store.snapshot())).not.toContain("dummy-");
	});

	it.each([
		{ file: "live", text: login("dummy-file-access", NOW + HOUR_MS), sent: ["Bearer dummy-file-access"] },
		{ file: "expired", text: login("dummy-file-access", NOW - 1), sent: [] },
		{ file: "malformed", text: "{}", sent: [] },
	])("never lets the Keychain stand in for a stored credential file ($file)", async ({ text, sent }) => {
		const { poller, requests } = pollerFor(agentDirWith(text));

		await poller.pollOnce();

		expect(requests).toEqual(sent);
		expect(security.calls).toEqual([]);
	});

	it.each([{ target: "gone" }, { target: "there without a credential file" }])(
		"never reads the Keychain for a linked account dir (its target is $target)",
		async ({ target }) => {
			const agentDir = agentDirWith();
			const accountDir = accountDirFor(agentDir, DIR_ID);
			const elsewhere = join(agentDir, "elsewhere");
			renameSync(accountDir, elsewhere);
			symlinkSync(elsewhere, accountDir);
			if (target === "gone") rmSync(elsewhere, { recursive: true });
			const { poller, requests } = pollerFor(agentDir);

			await poller.pollOnce();

			expect(requests).toEqual([]);
			expect(security.calls).toEqual([]);
		},
	);

	it("does not read an unreadable item again for an hour, not even when a person's turn forces a re-read", async () => {
		const { poller, clock, requests } = pollerFor(agentDirWith());
		await poller.pollOnce();
		security.secret = securityError(36, "User interaction is not allowed.");
		clock.now = NOW + INTERVAL_MS;
		await poller.pollOnce();
		const lockedAt = clock.now;
		security.calls.length = 0;

		for (const elapsed of [INTERVAL_MS, HOUR_MS - 1]) {
			clock.now = lockedAt + elapsed;
			await poller.pollOnce(undefined, { provider: PROVIDER });
		}
		expect(security.calls).toEqual([]);

		security.secret = login("dummy-keychain-access", lockedAt + 2 * HOUR_MS);
		clock.now = lockedAt + HOUR_MS;
		await poller.pollOnce();
		expect(requests).toHaveLength(2);
	});

	it("says that an expired access token renews on the account's next turn, until a look finds it renewed", async () => {
		security.secret = login("dummy-expired", NOW);
		const { poller, clock, requests, store } = pollerFor(agentDirWith());

		await poller.pollOnce();

		expect(requests).toEqual([]);
		expect(store.snapshot()).toEqual([expect.objectContaining({ account: "my", windows: [], error: TOKEN_EXPIRED })]);

		security.secret = login("dummy-renewed", NOW + HOUR_MS);
		clock.now = NOW + INTERVAL_MS;
		await poller.pollOnce();

		const [renewed] = store.snapshot();
		expect(renewed?.windows).toEqual([expect.objectContaining({ usedPercent: 41 })]);
		expect(renewed?.error).toBeUndefined();
	});

	it("keeps the last windows beside the expired token, and a turn's newer reading wins over it", async () => {
		const { poller, clock, store } = pollerFor(agentDirWith());
		await poller.pollOnce();
		security.secret = login("dummy-expired", NOW);
		clock.now = NOW + INTERVAL_MS;
		await poller.pollOnce();

		expect(store.snapshot()).toEqual([
			expect.objectContaining({ windows: [expect.objectContaining({ usedPercent: 41 })], error: TOKEN_EXPIRED }),
		]);

		const turn = [{ id: "claude:5h", label: "5h", usedPercent: 55 }];
		store.record(PROVIDER, "my", turn, new Date(clock.now + 1));
		clock.now += INTERVAL_MS - 1;
		await poller.pollOnce();

		expect(store.snapshot()[0]?.error).toBeUndefined();
		expect(store.snapshot()[0]?.windows).toEqual([expect.objectContaining({ usedPercent: 55 })]);
	});

	it("says that a token expired after the last turn, beside that turn's windows", async () => {
		const { poller, clock, store } = pollerFor(agentDirWith());
		await poller.pollOnce();
		const turnAt = NOW + 60_000;
		store.record(PROVIDER, "my", [{ id: "claude:5h", label: "5h", usedPercent: 55 }], new Date(turnAt));

		security.secret = login("dummy-expired", NOW);
		clock.now = NOW + 8 * HOUR_MS;
		await poller.pollOnce();

		expect(store.snapshot()).toEqual([
			expect.objectContaining({
				windows: [expect.objectContaining({ usedPercent: 55 })],
				reportedAt: new Date(turnAt).toISOString(),
				error: TOKEN_EXPIRED,
			}),
		]);
	});

	it("still finds a renewed login as soon as a person's turn forces a re-read", async () => {
		security.secret = login("dummy-expired", NOW);
		const { poller, clock, requests } = pollerFor(agentDirWith());
		await poller.pollOnce();

		security.secret = login("dummy-renewed", NOW + HOUR_MS);
		clock.now = NOW + 60_000;
		await poller.pollOnce(undefined, { provider: PROVIDER });

		expect(requests).toEqual(["Bearer dummy-renewed"]);
	});

	it.each([
		{ keychain: "no item", item: securityError(44, "could not be found in the keychain"), wait: INTERVAL_MS },
		{ keychain: "none off macOS", platform: "linux" as const, wait: INTERVAL_MS },
		// Reading these again can raise the same macOS access prompt, so they wait out the longest backoff.
		{ keychain: "locked", secret: securityError(36, "User interaction is not allowed."), wait: HOUR_MS },
		{ keychain: "unparsable item", secret: "not json", wait: HOUR_MS },
	])("stays pending without a request or an error ($keychain)", async ({ keychain: _keychain, wait, ...answers }) => {
		Object.assign(security, answers);
		const { poller, requests, store, cachePath } = pollerFor(agentDirWith());

		await poller.pollOnce();

		expect(requests).toEqual([]);
		expect(store.snapshot()).toEqual([]);
		const reading = readUsageCache(cachePath).accounts[`${PROVIDER}/my`];
		expect(reading).toMatchObject({ windows: [], pending: true, updatedAt: NOW, nextAt: NOW + wait });
		expect(reading?.error).toBeUndefined();
	});

	// The reader runs for real here, so a stand-in `security` comes first in PATH; off macOS the reader never runs one.
	it.skipIf(process.platform !== "darwin")("is what the process's own poller does", async () => {
		const agentDir = agentDirWith();
		writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ [PROVIDER]: CREDENTIAL }));
		const bin = join(agentDir, "bin");
		mkdirSync(bin);
		const secret = login("dummy-keychain-access", Date.now() + HOUR_MS);
		writeFileSync(
			join(bin, "security"),
			`#!/bin/sh\ncase " $* " in *" -w "*) echo '${secret}' ;; *) echo 'keychain: "login.keychain-db"' ;; esac\n`,
			{ mode: 0o755 },
		);
		vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
		const asked = new Promise<RequestInit | undefined>((resolve) => {
			vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
				resolve(init);
				return Response.json(PAYLOAD);
			});
		});

		const polling = startSubscriptionUsagePolling({ agentDir, report: () => {} });
		cleanups.unshift(() => polling.stop());

		expect((await asked)?.headers).toMatchObject({ Authorization: "Bearer dummy-keychain-access" });
	});
});
