import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Credential } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { SubscriptionLimitStore } from "../../../src/core/subscription-limits/limit-store.ts";
import {
	listPollAccounts,
	listUnaskableAccounts,
	type PollAccount,
	type UnaskableAccount,
} from "../../../src/core/subscription-limits/usage-accounts.ts";
import { UsageHttpError } from "../../../src/core/subscription-limits/usage-endpoints.ts";
import { UsagePoller, type UsagePollerDeps } from "../../../src/core/subscription-limits/usage-poller.ts";
import { SessionCommandRouter } from "../../../src/modes/rpc/session-command-router.ts";
import { SessionEventWriter } from "../../../src/modes/rpc/session-event-writer.ts";

const NOW = Date.parse("2026-12-25T00:00:00Z");
const CODEX = {
	rate_limit: { primary_window: { used_percent: 7, limit_window_seconds: 18_000, reset_at: 1_798_200_000 } },
};

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function poller(accounts: PollAccount[], more: Partial<UsagePollerDeps> = {}, unaskable: UnaskableAccount[] = []) {
	const dir = mkdtempSync(join(tmpdir(), "senpi-9661-"));
	dirs.push(dir);
	const store = new SubscriptionLimitStore();
	return new UsagePoller({
		store,
		cachePath: join(dir, "subscription-usage.json"),
		listAccounts: async () => accounts,
		listUnaskable: async () => unaskable,
		fetch: async () => CODEX,
		now: () => NOW,
		...more,
	});
}

const chatgpt = (more: Partial<PollAccount> = {}): PollAccount => ({
	provider: "chatgpt-subscription",
	account: "main",
	access: async () => ({ access: "x".repeat(48) }),
	...more,
});

describe("get_subscription_limits says how far the readings are (senpi#9661)", () => {
	it("is reading before the first pass, and finished with nothing unread when nobody is signed in", async () => {
		const usage = poller([]);
		expect(usage.readings()).toEqual({ state: "reading", unread: [] });
		await usage.pollOnce();
		expect(usage.readings()).toEqual({ state: "finished", unread: [] });
	});

	it("names an account as being read until its first answer, then leaves it to the records", async () => {
		const asked = Promise.withResolvers<void>();
		const answer = Promise.withResolvers<unknown>();
		const usage = poller([chatgpt()], {
			fetch: () => {
				asked.resolve();
				return answer.promise;
			},
		});
		const pass = usage.pollOnce();
		await asked.promise;
		expect(usage.readings()).toEqual({
			state: "reading",
			unread: [{ provider: "chatgpt-subscription", account: "main", reason: "reading" }],
		});
		answer.resolve(CODEX);
		await pass;
		expect(usage.readings()).toEqual({ state: "finished", unread: [] });
	});

	it("leaves a refused account to the records, which carry its error", async () => {
		const usage = poller([chatgpt()], {
			fetch: async () => {
				throw new UsageHttpError(401, undefined);
			},
		});
		await usage.pollOnce();
		expect(usage.readings()).toEqual({ state: "finished", unread: [] });
	});

	it("finishes with the reason for each account it cannot read", async () => {
		const usage = poller(
			[
				chatgpt({ access: async () => undefined, expired: () => true }),
				{
					provider: "anthropic-subscription",
					account: "locked",
					access: async () => ({ keychainUnreadable: true }),
				},
				{ provider: "anthropic-subscription", account: "empty", access: async () => undefined },
			],
			{},
			[{ provider: "anthropic-subscription", account: "retired", reason: "sign_in_required" }],
		);
		await usage.pollOnce();
		expect(usage.readings()).toEqual({
			state: "finished",
			unread: [
				{ provider: "chatgpt-subscription", account: "main", reason: "token_expired" },
				{ provider: "anthropic-subscription", account: "locked", reason: "keychain_unreadable" },
				{ provider: "anthropic-subscription", account: "empty", reason: "no_token" },
				{ provider: "anthropic-subscription", account: "retired", reason: "sign_in_required" },
			],
		});
	});

	it("counts an account whose token was renewed after the look as being read", async () => {
		let expired = true;
		const usage = poller([chatgpt({ access: async () => undefined, expired: () => expired })]);
		await usage.pollOnce();
		expired = false;
		expect(usage.readings()).toEqual({
			state: "reading",
			unread: [{ provider: "chatgpt-subscription", account: "main", reason: "reading" }],
		});
	});

	it("fails with a code while the accounts cannot be read, and recovers with the next pass", async () => {
		let broken = true;
		const usage = poller([], {
			listAccounts: async () => {
				if (broken) throw new Error("EACCES: /home/somebody/auth.json");
				return [];
			},
		});
		await expect(usage.pollOnce()).rejects.toThrow("EACCES");
		expect(usage.readings()).toEqual({ state: "failed", reason: "accounts_unreadable", unread: [] });
		broken = false;
		await usage.pollOnce();
		expect(usage.readings()).toEqual({ state: "finished", unread: [] });
	});

	it("does not take a store it could not read, or cannot yet, for nobody signed in", async () => {
		let unsure: "unreadable" | "locked" | undefined = "unreadable";
		const usage = poller([], { accountsUnsure: () => unsure });
		await usage.pollOnce();
		expect(usage.readings()).toEqual({ state: "failed", reason: "accounts_unreadable", unread: [] });
		unsure = "locked";
		expect(usage.readings()).toEqual({ state: "reading", unread: [] });
		unsure = undefined;
		expect(usage.readings()).toEqual({ state: "finished", unread: [] });
	});

	it("finishes for an account whose provider answers without any limits", async () => {
		const usage = poller([chatgpt()], { fetch: async () => ({ plan_type: "plus" }) });
		await usage.pollOnce();
		expect(usage.readings()).toEqual({
			state: "finished",
			unread: [{ provider: "chatgpt-subscription", account: "main", reason: "no_limits" }],
		});
	});

	it("tells a stored Claude account that needs a sign-in, which no poll asks about", async () => {
		const stored = {
			type: "oauth",
			access: "",
			refresh: "",
			expires: 0,
			accounts: [
				{
					name: "old",
					source: "login",
					store: "claude-cli",
					dirId: "0f8fad5b-d9cb-469f-a165-70867728950e",
					signInRequired: "legacy_sign_in_retired",
				},
			],
		} as unknown as Credential;
		const sources = {
			store: { read: async (id: string) => (id === "anthropic-subscription" ? stored : undefined) },
			env: () => undefined,
			now: () => NOW,
			agentDir: "/nowhere",
		};
		expect(await listPollAccounts(sources)).toEqual([]);
		expect(await listUnaskableAccounts(sources)).toEqual([
			{ provider: "anthropic-subscription", account: "old", reason: "sign_in_required" },
		]);
	});

	it("answers over RPC beside the unchanged accounts; a process that polls nothing says so", async () => {
		const writer = new SessionEventWriter(() => {});
		const router = new SessionCommandRouter({ list: () => [] } as never, writer, { cwd: "/tmp" });
		expect(await router.handle({ id: "q", type: "get_subscription_limits" })).toMatchObject({
			success: true,
			data: { accounts: expect.any(Array), readings: { state: "failed", reason: "not_polling", unread: [] } },
		});
	});
});
