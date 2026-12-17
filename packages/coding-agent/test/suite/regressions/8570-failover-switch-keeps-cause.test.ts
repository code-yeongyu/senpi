/**
 * senpi#8570: an account switch caused by a login this process could not read went out as
 * "...: it failed." with nothing in session.log. Every switch now logs its kind and the start of the
 * error, the notice names every kind, and a switch on a request without a session says it was a
 * background request.
 */
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import type { ProviderAccountFailoverEvent } from "../../../src/core/extensions/builtin/anthropic-subscription/account-events.ts";
import type { AccountSlot } from "../../../src/core/extensions/builtin/anthropic-subscription/accounts.ts";
import {
	classifySdkError,
	type SdkErrorKind,
} from "../../../src/core/extensions/builtin/anthropic-subscription/errors.ts";
import { runFailover } from "../../../src/core/extensions/builtin/anthropic-subscription/failover.ts";
import {
	overrideContinuityObservabilityBoundary,
	resetContinuityObservabilityBoundary,
} from "../../../src/core/extensions/builtin/anthropic-subscription/session-observability.ts";
import { seatDigest } from "../../../src/core/extensions/builtin/anthropic-subscription/seat-digest.ts";
import { formatAccountFailoverNotice } from "../../../src/modes/interactive/account-failover-notice.ts";

const NOW = Date.parse("2026-12-12T11:50:12Z");
const pinned: AccountSlot = { name: "default", source: "login", store: "claude-cli", dirId: "a".repeat(32) };
const team: AccountSlot = { name: "team", source: "login", store: "claude-cli", dirId: "b".repeat(32) };

type Done = { type: "done" };

afterEach(() => resetContinuityObservabilityBoundary());

describe("senpi#8570 account switches keep their cause", () => {
	it("logs the kind and the error of a switch away from an unreadable login", async () => {
		const logged: { event: string; data: Record<string, unknown> }[] = [];
		overrideContinuityObservabilityBoundary({ log: (event, data) => logged.push({ event, data }) });
		const switches: SdkErrorKind[] = [];
		const served: string[] = [];
		for await (const _ of runFailover<Done>({
			accounts: [{ ...pinned }, { ...team }],
			selectFn: (pool) => {
				const open = pool.find((slot) => (slot.blockedUntil ?? 0) <= NOW);
				if (open === undefined) throw new Error("no open account");
				return open;
			},
			runAttempt: async function* (slot) {
				served.push(slot.name);
				if (slot.name === pinned.name) throw new Error("Not logged in · Please run /login");
				yield { type: "done" } as Done;
			},
			classify: classifySdkError,
			store: new InMemoryCredentialStore(),
			providerId: "anthropic-subscription",
			now: () => NOW,
			onFailover: (event) => {
				if (event.nextAccount) switches.push(event.classification.kind);
			},
		}));
		expect(served).toEqual(["default", "team"]);
		expect(switches).toEqual(["login_unreadable"]);
		expect(logged.filter((entry) => entry.event === "account_failover")).toEqual([
			{
				event: "account_failover",
				data: {
					from: seatDigest("default"),
					to: seatDigest("team"),
					reason: "login_unreadable",
					error: "Not logged in · Please run /login",
				},
			},
		]);
	});

	const kinds: SdkErrorKind[] = [
		"rate_limit",
		"overloaded",
		"auth_error",
		"login_unreadable",
		"billing",
		"org_not_allowed",
		"entitlement",
		"context_overflow",
		"long_context_unavailable",
		"other",
	];

	it.each(kinds)("names the %s kind instead of a bare 'it failed'", (reason) => {
		const event: ProviderAccountFailoverEvent = { type: "failover", provider: "p", from: "a", to: "b", reason };
		expect(formatAccountFailoverNotice(event)).not.toMatch(/: it failed\.$/);
	});

	it("says a switch on a request without a session came from a background request", () => {
		expect(
			formatAccountFailoverNotice({
				type: "failover",
				provider: "anthropic-subscription",
				from: "default",
				to: "team",
				reason: "login_unreadable",
				background: true,
			}),
		).toBe(
			"A background request switched anthropic-subscription account default -> team: this process could not read its login.",
		);
	});
});
