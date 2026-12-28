/**
 * senpi#5350: Claude Code records when an account's sign-in itself ends (`refreshTokenExpiresAt`), and nothing
 * surfaced it: the login simply failed one day. The end is read from the store, shown in /claude-account, and
 * announced once per process when it is three days or less away.
 */
import { afterEach, describe, expect, it } from "vitest";
import {
	type ProviderAccountEvent,
	subscribeProviderAccountEvents,
} from "../../../src/core/extensions/builtin/anthropic-subscription/account-events.ts";
import { formatClaudeAccountList } from "../../../src/core/extensions/builtin/anthropic-subscription/account-list.ts";
import type { AccountSlot } from "../../../src/core/extensions/builtin/anthropic-subscription/accounts.ts";
import { parseClaudeCliLogin } from "../../../src/core/extensions/builtin/anthropic-subscription/claude-cli-account-dir.ts";
import { noteSignInEnd } from "../../../src/core/extensions/builtin/anthropic-subscription/sign-in-end.ts";

const NOW = Date.parse("2026-12-18T00:00:00Z");
const DAY = 24 * 60 * 60 * 1_000;
const slot: AccountSlot = { name: "work", source: "login", store: "claude-cli", dirId: "c".repeat(32) };

function oauth(fields: Record<string, unknown>) {
	return { claudeAiOauth: { accessToken: "test-token", ...fields } };
}

function list(signInEnds?: ReadonlyMap<string, number>): string {
	return formatClaudeAccountList({
		accounts: [slot],
		pinned: undefined,
		pinSource: "stored",
		affinityPick: undefined,
		affinityError: undefined,
		now: NOW,
		...(signInEnds === undefined ? {} : { signInEnds }),
	});
}

let unsubscribe: (() => void) | undefined;
afterEach(() => unsubscribe?.());

describe("senpi#5350 a Claude sign-in's end is kept and surfaced", () => {
	it("reads refreshTokenExpiresAt from a live and from a stale login", () => {
		const endsAt = NOW + 20 * DAY;
		expect(parseClaudeCliLogin(oauth({ expiresAt: NOW + 60_000, refreshTokenExpiresAt: endsAt }), NOW)).toEqual({
			kind: "token",
			accessToken: "test-token",
			signInEndsAt: endsAt,
		});
		expect(parseClaudeCliLogin(oauth({ expiresAt: NOW - 1, refreshTokenExpiresAt: endsAt }), NOW)).toEqual({
			kind: "stale",
			signInEndsAt: endsAt,
		});
		expect(parseClaudeCliLogin(oauth({ expiresAt: NOW + 60_000 }), NOW)).toEqual({
			kind: "token",
			accessToken: "test-token",
		});
	});

	it("lists the end date, and asks for a new sign-in when it is three days or less away", () => {
		expect(list(new Map([[slot.name, NOW + 20 * DAY]]))).toContain("sign-in valid until 2027-01-07");
		const soon = list(new Map([[slot.name, NOW + 2 * DAY]]));
		expect(soon).toContain("sign-in ends ");
		expect(soon).toContain("run /login anthropic-subscription before then");
		expect(list(new Map([[slot.name, NOW - 1]]))).toContain("sign-in ended; run /login anthropic-subscription");
		expect(list()).not.toContain("sign-in");
	});

	it("announces an ending sign-in once per account and end time", () => {
		const events: ProviderAccountEvent[] = [];
		unsubscribe = subscribeProviderAccountEvents((event) => events.push(event));
		noteSignInEnd("far-5350", NOW + 10 * DAY, NOW);
		noteSignInEnd("soon-5350", NOW + DAY, NOW);
		noteSignInEnd("soon-5350", NOW + DAY, NOW);
		noteSignInEnd("soon-5350", NOW + 2 * DAY, NOW);
		expect(events).toEqual([
			{ type: "sign_in_ending", provider: "anthropic-subscription", account: "soon-5350", endsAt: NOW + DAY },
			{ type: "sign_in_ending", provider: "anthropic-subscription", account: "soon-5350", endsAt: NOW + 2 * DAY },
		]);
	});
});
