import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryCredentialStore, revokeStoredOAuth } from "../src/auth/credential-store.ts";
import { chatgptSubscriptionOAuth } from "../src/auth/oauth/chatgpt-subscription.ts";
import { cursorOAuth } from "../src/auth/oauth/cursor.ts";
import { kimiCodingOAuth } from "../src/auth/oauth/kimi-coding.ts";
import { xaiOAuth } from "../src/auth/oauth/xai.ts";
import { appendLoginSlot, removeSlot, upsertSlot } from "../src/auth/pool/slots.ts";
import { resolveRefreshCredential } from "../src/auth/refresh-credential.ts";
import { resolveProviderAuth } from "../src/auth/resolve.ts";
import type { CredentialStore, OAuthAuth, OAuthCredential } from "../src/auth/types.ts";
import { OAuthReauthorizationRequiredError, OAuthTokenEndpointError } from "../src/utils/oauth-refresh-error.ts";

const original = { type: "oauth", access: "old", refresh: "original", expires: 1 } as const;
const fresh = { type: "oauth", access: "new", refresh: "replacement", expires: 4_102_444_800_000 } as const;
const context = { env: async () => undefined, fileExists: async () => false };

async function fixture() {
	const backing = new InMemoryCredentialStore();
	await backing.modify("fixture", async () => ({
		...original,
		accounts: [
			{ ...original, name: "first" },
			{ ...fresh, name: "second" },
		],
	}));
	let busy = false;
	const store: CredentialStore = {
		read: backing.read.bind(backing),
		list: backing.list.bind(backing),
		delete: backing.delete.bind(backing),
		modify: (...args) => (busy ? Promise.reject(new Error("store busy")) : backing.modify(...args)),
		withRefreshLock: (_provider, _slot, fn) => fn(new AbortController().signal),
	};
	const request = (oauth: OAuthAuth, slotName?: string) =>
		resolveProviderAuth({ id: "fixture", auth: { oauth } }, store, context, { slotName });
	const refuse = (error: Error, cleanupFails = false): OAuthAuth => ({
		...xaiOAuth,
		async refresh() {
			busy = cleanupFails;
			throw error;
		},
	});
	const loseAnswer = async () => {
		await expect(
			request(
				{
					...xaiOAuth,
					async refresh() {
						busy = true;
						return fresh;
					},
				},
				"first",
			),
		).rejects.toThrow("store busy");
		busy = false;
	};
	return { request, refuse, loseAnswer, backing, store, read: () => backing.read("fixture") };
}

afterEach(() => vi.unstubAllGlobals());

describe("interrupted OAuth renewal", () => {
	it.each([
		["ChatGPT", chatgptSubscriptionOAuth, 400, { error: { code: "refresh_token_reused" } }],
		["xAI", xaiOAuth, 400, { error: "invalid_grant" }],
		["Cursor", cursorOAuth, 200, { shouldLogout: true }],
		["Kimi", kimiCodingOAuth, 400, { error: "invalid_grant" }],
	] as const)("%s refuses the lost grant; the other account still works", async (_name, oauth, status, body) => {
		const { request, loseAnswer, read } = await fixture();
		await loseAnswer();
		const endpoint = vi.fn(async () => Response.json({ ...body, error_description: "private-response" }, { status }));
		vi.stubGlobal("fetch", endpoint);
		const failure = await request(oauth, "first").catch((error: unknown) => error);
		expect(failure).toMatchObject({
			code: "oauth",
			message: expect.stringMatching(/fixture.*first.*interrupted.*\/login fixture/i),
		});
		expect(JSON.stringify(failure, ["message", "cause", "stack"])).not.toContain("private-response");
		// Whoever hits the refusal first, a catalog refresh at startup for example, every later request says the same.
		await expect(request(oauth, "first")).rejects.toThrow(/first.*\/login fixture/);
		expect(endpoint).toHaveBeenCalledTimes(1);
		expect(await request(xaiOAuth, "second")).toMatchObject({ auth: { apiKey: fresh.access } });
		expect(await read()).toMatchObject({ accounts: [{ name: "first", refresh: "" }, { refresh: fresh.refresh }] });
	});

	it("keeps evidence through a 503 and a timeout, then handles a flat refusal", async () => {
		const { request, refuse, loseAnswer, read } = await fixture();
		await loseAnswer();
		for (const failure of [
			new OAuthTokenEndpointError("unavailable", 503),
			new DOMException("timeout", "TimeoutError"),
		]) {
			await expect(request(refuse(failure))).rejects.toMatchObject({ cause: failure });
			expect(await read()).toHaveProperty("pendingOAuthRefresh.first");
		}
		await expect(
			request(refuse(new OAuthReauthorizationRequiredError("invalid_refresh_token", 401))),
		).rejects.toThrow(/first.*\/login fixture/);
		expect(await request(xaiOAuth, "second")).toMatchObject({ auth: { apiKey: fresh.access } });
	});

	it.each([
		["a 403 without a code", 403, {}],
		["a 401 that names a client fault", 401, { error: "invalid_client" }],
	])("keeps the sign-in when Kimi answers %s after an interrupted renewal", async (_name, status, body) => {
		const { request, loseAnswer, read } = await fixture();
		await loseAnswer();
		vi.stubGlobal("fetch", async () => Response.json(body, { status }));
		await expect(request(kimiCodingOAuth, "first")).rejects.not.toThrow(/\/login/);
		expect(await read()).toMatchObject({ accounts: [{ name: "first", refresh: original.refresh }, {}] });
		await request(
			{ ...xaiOAuth, refresh: async () => ({ ...fresh, access: "renewed", refresh: "rotated" }) },
			"first",
		);
		expect(await read()).not.toHaveProperty("pendingOAuthRefresh");
	});

	it("still names the reason after a background catalog refresh met the refusal", async () => {
		const { request, refuse, loseAnswer, backing, store } = await fixture();
		await loseAnswer();
		const oauth = refuse(new OAuthReauthorizationRequiredError("invalid_grant", 400));
		const stored = await backing.read("fixture");
		await expect(
			resolveRefreshCredential(
				{ id: "fixture", auth: { oauth } },
				store,
				context,
				stored,
				AbortSignal.timeout(5_000),
			),
		).rejects.toThrow();
		await expect(request(oauth)).rejects.toThrow(/first.*\/login fixture/);
	});

	it("repairs the refused account in place on the next plain sign-in", async () => {
		const { request, refuse, loseAnswer, read } = await fixture();
		await loseAnswer();
		await expect(
			request(refuse(new OAuthReauthorizationRequiredError("invalid_grant", 400)), "first"),
		).rejects.toThrow();
		// As with a real token: a blank one names nobody.
		const people: Record<string, string> = {
			[original.access]: "person",
			"signed-in": "person",
			[fresh.access]: "other",
		};
		const accountIdentity = ({ access }: { access: string }) => people[access];
		const signIn: OAuthCredential = { ...fresh, access: "signed-in", refresh: "signed-in-grant" };
		const next = appendLoginSlot(await read(), signIn, undefined, { accountIdentity });
		expect(next).toMatchObject({
			accounts: [
				{ name: "first", refresh: "signed-in-grant" },
				{ name: "second", refresh: fresh.refresh },
			],
		});
		expect(next).not.toHaveProperty("pendingOAuthRefresh");
	});

	it.each([
		["an answer", new OAuthTokenEndpointError("unavailable", 503), false],
		["no answer", new DOMException("timeout", "TimeoutError"), true],
		["no connection", Object.assign(new Error("fetch failed"), { cause: { code: "ENOTFOUND" } }), false],
	])(
		"a first renewal that ends with %s keeps the mark only when the grant may be used up",
		async (_name, failure, kept) => {
			const { request, refuse, read } = await fixture();
			await expect(request(refuse(failure), "first")).rejects.toMatchObject({ cause: failure });
			expect(Object.hasOwn((await read()) ?? {}, "pendingOAuthRefresh")).toBe(kept);
		},
	);

	it("preserves the provider failure if cleanup cannot write", async () => {
		const { request, refuse, read } = await fixture();
		const failure = new OAuthTokenEndpointError("provider unavailable", 503);
		await expect(request(refuse(failure, true))).rejects.toMatchObject({ cause: failure });
		expect(await read()).toHaveProperty("pendingOAuthRefresh.first");
	});

	it("clears the mark in the successful retry write", async () => {
		const { request, loseAnswer, read } = await fixture();
		await loseAnswer();
		await request({ ...xaiOAuth, refresh: async () => ({ ...fresh, access: "renewed", refresh: "rotated" }) });
		expect(await read()).toMatchObject({ access: "renewed" });
		expect(await read()).not.toHaveProperty("pendingOAuthRefresh");
	});

	it("does not report a loss when the account was signed in again meanwhile", async () => {
		const { request, loseAnswer, backing, read } = await fixture();
		await loseAnswer();
		const signIn: OAuthCredential = { ...fresh, access: "signed-in", refresh: "signed-in-grant" };
		await expect(
			request(
				{
					...xaiOAuth,
					async refresh() {
						await backing.modify("fixture", async (current) =>
							appendLoginSlot(current, signIn, undefined, { reauthorizeSlot: "first" }),
						);
						throw new OAuthReauthorizationRequiredError("invalid_grant", 400);
					},
				},
				"first",
			),
		).rejects.toThrow(/changed during authentication. Retry/);
		expect(await read()).toMatchObject({ accounts: [{ refresh: "signed-in-grant" }, { refresh: fresh.refresh }] });
	});

	it("drops only the signed-out account's mark", async () => {
		const { backing, read } = await fixture();
		await backing.modify("fixture", async (stored) =>
			stored?.type === "oauth" ? { ...stored, pendingOAuthRefresh: { first: "one", second: "two" } } : undefined,
		);
		const oauth: OAuthAuth = { ...xaiOAuth, revoke: async () => ({ status: "revoked" }) };
		await revokeStoredOAuth(backing, "fixture", oauth, { slotId: "second" });
		expect(await read()).toMatchObject({ pendingOAuthRefresh: { first: "one" } });
		expect(await read()).not.toHaveProperty("pendingOAuthRefresh.second");
	});

	it("drops only a removed or replaced account's mark", () => {
		const pool = {
			...original,
			accounts: [
				{ ...original, name: "first" },
				{ ...fresh, name: "second" },
			],
			pendingOAuthRefresh: { first: "one", second: "two" },
		};
		const replacement: OAuthCredential = { ...fresh, access: "other", refresh: "other-grant" };
		for (const result of [
			removeSlot(pool, "first"),
			upsertSlot(pool, { ...replacement, name: "first" }),
			appendLoginSlot(pool, replacement, undefined, { reauthorizeSlot: "first" }),
			appendLoginSlot(pool, { ...pool, accounts: [{ ...replacement, name: "first" }] }),
		])
			expect(result).toHaveProperty("pendingOAuthRefresh", { second: "two" });
	});
});
