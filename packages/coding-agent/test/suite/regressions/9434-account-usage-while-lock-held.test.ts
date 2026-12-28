// senpi#9434: while another process holds auth.json's lock at startup, the account lists said "none" for stored
// accounts and the usage poll knew no account to show a reading for. The lock is real: a second process holds it.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthStorage } from "../../../src/core/auth-storage.ts";
import { registerClaudeAccountCommand } from "../../../src/core/extensions/builtin/anthropic-subscription/account-command.ts";
import { SENTINEL_OAUTH_FIELDS } from "../../../src/core/extensions/builtin/anthropic-subscription/accounts.ts";
import accountExtension from "../../../src/core/extensions/builtin/account/index.ts";
import gptAccountExtension from "../../../src/core/extensions/builtin/gpt-account.ts";
import type { ExtensionAPI } from "../../../src/core/extensions/types.ts";
import { type AccountLimits, subscriptionLimits } from "../../../src/core/subscription-limits/limit-store.ts";
import { readUsageCache, usageKey } from "../../../src/core/subscription-limits/usage-cache.ts";
import { startSubscriptionUsagePolling } from "../../../src/core/subscription-limits/usage-poller.ts";
import { holdLockFromAnotherProcess } from "../../support/auth-lock-holder.ts";
import { cliSlot } from "../../support/claude-cli-test-slots.ts";
import { type Command, createAccountCommandContext, registerCommand } from "../account-command-harness.ts";

const CLAUDE = "anthropic-subscription";
const CHATGPT = "chatgpt-subscription";
const GPT_SLOT = { name: "gpt-9434", access: "dummy-access", refresh: "dummy-refresh", expires: 4_102_444_800_000 };

let agentDir: string;
let authPath: string;
let release: () => Promise<void>;

beforeEach(async () => {
	agentDir = mkdtempSync(join(tmpdir(), "senpi-9434-"));
	authPath = join(agentDir, "auth.json");
	writeFileSync(
		authPath,
		JSON.stringify({
			[CLAUDE]: {
				type: "oauth",
				...SENTINEL_OAUTH_FIELDS,
				accounts: [cliSlot("claude-9434")],
				pinned: "claude-9434",
			},
			[CHATGPT]: { type: "oauth", ...GPT_SLOT, accounts: [{ ...GPT_SLOT, source: "login" }] },
		}),
	);
	release = await holdLockFromAnotherProcess(authPath);
});

afterEach(async () => {
	await release();
	vi.unstubAllGlobals();
	rmSync(agentDir, { recursive: true, force: true });
});

function claudeAccountCommand(): Command {
	return registerCommand("claude-account", (pi) =>
		registerClaudeAccountCommand(
			Object.assign(pi, { registerFlag: () => undefined, on: () => undefined }) as unknown as ExtensionAPI,
			{ loadSettings: () => ({}), environment: () => undefined },
		),
	);
}

describe("account usage while another process holds auth.json's lock (senpi#9434)", () => {
	it.each([
		["/claude-account", "", "claude-9434", claudeAccountCommand],
		["/gpt-account", "", "gpt-9434", () => registerCommand("gpt-account", gptAccountExtension)],
		["/account", CHATGPT, "gpt-9434", () => registerCommand("account", accountExtension)],
	] as const)("%s lists the stored accounts and leaves auth.json as it was", async (_name, args, account, command) => {
		const before = readFileSync(authPath);
		const storage = AuthStorage.create(authPath);
		expect(storage.isCredentialStoreBusy()).toBe(true);
		const { ctx, notices } = createAccountCommandContext(storage, agentDir);

		await command().handler(args, ctx);

		expect(notices.map((notice) => notice.message).join("\n")).toContain(account);
		expect(storage.isCredentialStoreBusy()).toBe(true);
		expect(readFileSync(authPath).equals(before)).toBe(true);
	});

	it.each([
		["unpin", undefined],
		["pin claude-9434", "claude-9434"],
	])("/claude-account %s knows the stored account and waits for the lock", async (args, pinned) => {
		const { ctx, notices } = createAccountCommandContext(AuthStorage.create(authPath), agentDir);

		const done = claudeAccountCommand().handler(args, ctx);
		await release();
		release = async () => {};
		await done;

		expect(notices.map((notice) => notice.message).join("\n")).toMatch(
			/^(Unpinned|Pinned) Anthropic Subscription account/,
		);
		expect(JSON.parse(readFileSync(authPath, "utf8"))[CLAUDE].pinned).toBe(pinned);
	});

	it("/claude-account says the lock is why there is no usage to show", async () => {
		const polling = startSubscriptionUsagePolling({ agentDir, report: () => {} });
		try {
			const { ctx, notices } = createAccountCommandContext(AuthStorage.create(authPath), agentDir);

			await claudeAccountCommand().handler("", ctx);

			expect(notices.map((notice) => notice.message).join("\n")).toMatch(
				/limits +waiting: another process is using/,
			);
		} finally {
			polling.stop();
		}
	});

	it("the usage poll hands over readings the machine already has and asks for none, even one that is due", async () => {
		const now = Date.now();
		const reading = {
			windows: [{ id: "w:5h", label: "5h", usedPercent: 41 }],
			updatedAt: now,
			nextAt: now + 3_600_000,
		};
		const cachePath = join(agentDir, "subscription-usage.json");
		const accounts = {
			[usageKey(CLAUDE, "claude-9434")]: reading,
			[usageKey(CHATGPT, "gpt-9434")]: { ...reading, nextAt: now - 1 },
		};
		writeFileSync(cachePath, JSON.stringify({ accounts, fetching: {} }));
		const fetched = vi.fn(() => Promise.reject(new Error("the lock holder may be rotating the token")));
		vi.stubGlobal("fetch", fetched);
		const reported = new Map<string, AccountLimits>();
		const both = Promise.withResolvers<void>();
		const unsubscribe = subscriptionLimits.subscribe((limits) => {
			reported.set(limits.account, limits);
			if (reported.has("claude-9434") && reported.has("gpt-9434")) both.resolve();
		});
		const deadline = setTimeout(() => both.reject(new Error("the poll reported no reading")), 15_000);
		const polling = startSubscriptionUsagePolling({ agentDir, report: () => {} });
		try {
			await both.promise;
		} finally {
			clearTimeout(deadline);
			polling.stop();
			unsubscribe();
		}

		expect(reported.get("claude-9434")?.windows).toEqual(reading.windows);
		// A pass claims what it is about to ask for in the same step that hands over the readings.
		expect(readUsageCache(cachePath)).toEqual({ accounts, fetching: {} });
		expect(fetched).not.toHaveBeenCalled();
	});
});
