import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import {
	type AccountSlot,
	type AnthropicSubscriptionCredential,
	emptyCredential,
} from "../../../src/core/extensions/builtin/anthropic-subscription/accounts.ts";
import { selectAccount } from "../../../src/core/extensions/builtin/anthropic-subscription/affinity.ts";
import { classifySdkError } from "../../../src/core/extensions/builtin/anthropic-subscription/errors.ts";
import { runFailover } from "../../../src/core/extensions/builtin/anthropic-subscription/failover.ts";
import { cliAuthBlock, cliDirId, cliSlot } from "../../support/claude-cli-test-slots.ts";

const PROVIDER = "anthropic-subscription";
const START = Date.UTC(2026, 11, 20, 4, 4, 7);
const HOUR = 3_600_000;
const FAILURE = "You've hit your Fable limit · resets Dec 25, 3pm (America/Los_Angeles). Switch to another model";

// Commit another turn's account hold between selection and the SDK's model refusal.
describe("concurrent subscription limits (#9060)", () => {
	it.each(["env", "login"])("keeps the independent hold and sibling model on the %s slot", async (source) => {
		const selected: AccountSlot =
			source === "env" ? { source, name: "env", access: "", refresh: "", expires: 0 } : cliSlot("login");
		const slot = { ...selected, modelBlocks: { opus: { blockedUntil: START + HOUR } } };
		const store = new InMemoryCredentialStore();
		const concurrent = {
			blockedAt: START + 1,
			blockedUntil: START + HOUR,
			blockReason: "rate_limit",
			modelBlocks: { sonnet: { blockedUntil: START + 2 * HOUR } },
		};
		let now = START;
		const stream = runFailover({
			accounts: [slot],
			selectFn: (accounts) => selectAccount(accounts, { now, model: "claude-fable-5-2" }),
			runAttempt: async () => {
				await store.modify(PROVIDER, async () => ({
					...emptyCredential(),
					...(source === "env"
						? { slotState: { env: concurrent } }
						: { accounts: [{ ...selected, ...concurrent }] }),
				}));
				now += 2;
				throw new Error(FAILURE);
			},
			classify: classifySdkError,
			model: "claude-fable-5-2",
			store,
			providerId: PROVIDER,
			now: () => now,
		});
		await expect(stream.next()).rejects.toThrow("Fable limit");
		const stored = (await store.read(PROVIDER)) as AnthropicSubscriptionCredential;
		const state = source === "env" ? stored.slotState?.env : stored.accounts?.[0];
		expect(state?.modelBlocks?.opus).toBeUndefined();
		expect(state).toMatchObject({
			...concurrent,
			modelBlocks: { ...concurrent.modelBlocks, fable: { blockedUntil: START + 2 + 48 * HOUR } },
		});
	});

	it.each(["replaced", "auth_error"])("respects a concurrent %s login verdict", async (change) => {
		const selected = cliSlot("login");
		const current =
			change === "replaced"
				? cliSlot("login", { dirId: cliDirId("new") })
				: cliSlot("login", cliAuthBlock(selected.dirId, START + HOUR, START + 1));
		const store = new InMemoryCredentialStore();
		const stream = runFailover({
			accounts: [selected],
			selectFn: (accounts) => selectAccount(accounts, { now: START }),
			runAttempt: async () => {
				await store.modify(PROVIDER, async () => ({ ...emptyCredential(), accounts: [current] }));
				throw new Error(FAILURE);
			},
			classify: classifySdkError,
			store,
			providerId: PROVIDER,
			now: () => START + 2,
		});
		await expect(stream.next()).rejects.toThrow("Fable limit");
		const stored = (await store.read(PROVIDER)) as AnthropicSubscriptionCredential;
		const next = stored.accounts?.[0];
		expect(next).toMatchObject(current);
		if (change === "replaced") expect(next?.modelBlocks).toBeUndefined();
		else expect(next?.modelBlocks?.fable?.blockedUntil).toBe(START + 2 + 48 * HOUR);
	});
});
