import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { InMemoryCredentialStore } from "../src/auth/credential-store.ts";
import type { AuthInteraction } from "../src/auth/types.ts";
import { createModels } from "../src/models.ts";
import { googleAntigravityProvider } from "../src/providers/google-antigravity.ts";
import records from "./fixtures/antigravity-login.json" with { type: "json" };

afterEach(() => vi.unstubAllGlobals());

function setup() {
	const keyring = new Map<string, string>();
	const credentials = new InMemoryCredentialStore();
	const models = createModels({ credentials });
	const provider = googleAntigravityProvider({
		client: { clientId: "fixture.invalid", clientSecret: "fixture-client" },
		userAgent: "omo/1.2.3",
		secretStore: {
			get: async (name) => keyring.get(name),
			set: async (name, value) => {
				keyring.set(name, value);
			},
			delete: async (name) => {
				keyring.delete(name);
			},
		},
	});
	models.setProvider(provider);
	let authUrl = new URL("https://example.invalid");
	const notices: string[] = [];
	const interaction: AuthInteraction = {
		notify(event) {
			if (event.type === "auth_url") authUrl = new URL(event.url);
			if (event.type === "info") notices.push(event.message);
		},
		async prompt() {
			const params = authUrl.searchParams;
			return params.get("redirect_uri") + "?code=grant&state=" + params.get("state");
		},
	};
	const fetch = vi.fn(async (url: string, init: RequestInit) => {
		if (url === "https://oauth2.googleapis.com/token") {
			const form = new URLSearchParams(String(init.body));
			expect(form.get("client_id")).toBe("fixture.invalid");
			if (form.get("grant_type") === "refresh_token") {
				expect(form.get("refresh_token")).toBe(records.exchange.refresh_token);
				return Response.json(records.refresh);
			}
			const hash = createHash("sha256")
				.update(form.get("code_verifier") ?? "")
				.digest("base64url");
			expect(authUrl.searchParams.get("code_challenge")).toBe(hash);
			expect(form.get("redirect_uri")).toBe(authUrl.searchParams.get("redirect_uri"));
			expect(form.get("code")).toBe("grant");
			return Response.json(records.exchange);
		}
		if (url === "https://www.googleapis.com/oauth2/v1/userinfo?alt=json") return Response.json(records.profile);
		if (url === "https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist")
			return Response.json(records.project);
		if (url === "https://daily-cloudcode-pa.sandbox.googleapis.com/v1internal:streamGenerateContent?alt=sse") {
			expect(new Headers(init.headers).get("authorization")).toBe("Bearer fixture-second");
			expect(JSON.parse(String(init.body))).toMatchObject({
				project: "project-one",
				model: "gemini-3-flash",
				request: { generationConfig: { thinkingConfig: { thinkingLevel: "HIGH" } } },
			});
			return new Response(readFileSync(new URL("./fixtures/antigravity.sse", import.meta.url), "utf8"));
		}
		throw new Error("Unrecorded endpoint");
	});
	vi.stubGlobal("fetch", fetch);
	const login = () => models.login(provider.id, "oauth", interaction);
	return { keyring, models, credentials, provider, notices, interaction, fetch, login };
}

it("runs /login through the provider registry, refreshes under the store lock, streams and signs out", async () => {
	const { login, keyring, models, credentials, provider, notices, fetch } = setup();
	await login();
	expect(notices.join(" ")).toMatch(/quota/i);
	expect(keyring.size).toBe(1);
	const saved = await credentials.read(provider.id);
	expect(saved).toMatchObject({ email: records.profile.email, projectId: "project-one" });
	expect(JSON.stringify(saved)).not.toContain("fixture-first");
	expect(JSON.stringify(saved)).not.toContain("fixture-renewable");
	const model = models.getModel(provider.id, "gemini-3-flash");
	if (!model) throw new Error("Missing subscription model");
	const result = await models.completeSimple(
		model,
		{ messages: [{ role: "user", content: "Hello", timestamp: 1 }] },
		{ reasoning: "high" },
	);
	expect(result.stopReason, result.errorMessage).toBe("toolUse");
	await models.getAuth(provider.id);
	expect(fetch.mock.calls.filter(([url]) => url.endsWith("/token"))).toHaveLength(2);
	await models.logout(provider.id);
	expect(keyring.size).toBe(0);
	expect(await models.getAuth(provider.id)).toBeUndefined();
});
it("rejects a pasted callback from another login before exchanging the code", async () => {
	const { login, interaction, fetch } = setup();
	interaction.prompt = async () => "http://127.0.0.1/oauth-callback?code=x&state=other";
	await expect(login()).rejects.toThrow(/state/i);
	expect(fetch).not.toHaveBeenCalled();
});
it("never substitutes a shared project when the account has no entitlement", async () => {
	const { login, fetch, keyring } = setup();
	fetch.mockImplementation(async (url) =>
		url.endsWith("/token") ? Response.json(records.exchange) : new Response("", { status: 403 }),
	);
	await expect(login()).rejects.toThrow(/project|eligible/i);
	expect(keyring.size).toBe(0);
});

it("refuses a partial grant before sending the token to Cloud Code", async () => {
	const { login, fetch, keyring } = setup();
	fetch.mockResolvedValueOnce(
		Response.json({ ...records.exchange, scope: "https://www.googleapis.com/auth/userinfo.email" }),
	);
	await expect(login()).rejects.toThrow(/scope/i);
	expect(fetch).toHaveBeenCalledTimes(1);
	expect(keyring.size).toBe(0);
});

it("reports discovery failures to the loopback browser without saving a login", async () => {
	const local = globalThis.fetch;
	const { login, interaction, fetch, keyring } = setup();
	const paste = interaction.prompt;
	const status = Promise.withResolvers<number>();
	interaction.prompt = async (prompt) => {
		const url = new URL(await paste(prompt));
		if (url.hostname !== "127.0.0.1") throw new Error("Expected a loopback callback");
		const response = await local(url, { redirect: "error" });
		status.resolve(response.status);
		return "";
	};
	fetch.mockImplementation(async (url) =>
		url.endsWith("/token") ? Response.json(records.exchange) : new Response("", { status: 403 }),
	);
	await expect(login()).rejects.toThrow(/project|eligible/i);
	expect(await status.promise).toBe(502);
	expect(keyring.size).toBe(0);
});

// senpi#8601: a login belongs to the desktop client that requested it.
it("refuses another client's stored session for both request auth and renewal", async () => {
	const { login, provider, fetch } = setup();
	const saved = await login();
	const oauth = provider.auth.oauth;
	if (saved.type !== "oauth" || !oauth) throw new Error("Expected OAuth sign-in");
	const foreign = { ...saved, clientId: "another-client.invalid" };
	fetch.mockClear();
	await expect(oauth.toAuth(foreign)).rejects.toMatchObject({ code: "invalid_grant" });
	await expect(oauth.refresh(foreign, new AbortController().signal)).rejects.toMatchObject({ code: "invalid_grant" });
	expect(fetch).not.toHaveBeenCalled();
});

it("rejects a grant without a refresh token before discovery or persistence", async () => {
	const { login, fetch, keyring } = setup();
	fetch.mockResolvedValueOnce(Response.json({ access_token: "short-lived", expires_in: 3600 }));
	await expect(login()).rejects.toThrow(/refresh token/i);
	expect(fetch).toHaveBeenCalledTimes(1);
	expect(keyring.size).toBe(0);
});

// senpi#8601: Google may issue only an access token on renewal (RFC 6749 §6).
it("retains the saved refresh token until Google rotates it", async () => {
	const { login, provider, fetch } = setup();
	const saved = await login();
	const oauth = provider.auth.oauth;
	if (saved.type !== "oauth" || !oauth) throw new Error("Expected OAuth sign-in");
	const signal = new AbortController().signal;
	fetch.mockResolvedValueOnce(Response.json({ access_token: "fixture-renewed", expires_in: 3600 }));
	const renewed = await oauth.refresh(saved, signal);
	expect(renewed.access).not.toBe(saved.access);
	expect(renewed.refresh).toBe(saved.refresh);
	expect(renewed.expires).toBeGreaterThan(saved.expires);

	// The fixture checks the submitted refresh token before returning a replacement.
	const rotated = await oauth.refresh(renewed, signal);
	expect(rotated.refresh).not.toBe(renewed.refresh);
});

it.each([null, "", " ", 42])(
	"rejects a malformed replacement (%j) without changing the keyring",
	async (replacement) => {
		const { login, provider, fetch, keyring } = setup();
		const saved = await login();
		const oauth = provider.auth.oauth;
		if (saved.type !== "oauth" || !oauth) throw new Error("Expected OAuth sign-in");
		const before = new Map(keyring);
		fetch.mockResolvedValueOnce(Response.json({ ...records.refresh, refresh_token: replacement }));
		await expect(oauth.refresh(saved, new AbortController().signal)).rejects.toThrow(/refresh token/i);
		expect(keyring).toEqual(before);
	},
);

it("rejects a malformed project reply without saving the login", async () => {
	const { login, fetch, keyring } = setup();
	fetch.mockResolvedValueOnce(Response.json(records.exchange)).mockResolvedValue(Response.json(null));
	await expect(login()).rejects.toThrow(/project/i);
	expect(keyring.size).toBe(0);
});

it("rejects a whitespace-only access token before sending it to another endpoint", async () => {
	const { login, fetch, keyring } = setup();
	fetch.mockResolvedValueOnce(Response.json({ ...records.exchange, access_token: " " }));
	await expect(login()).rejects.toThrow(/token exchange/i);
	expect(fetch).toHaveBeenCalledTimes(1);
	expect(keyring.size).toBe(0);
});

it("ignores a malformed optional profile and retains the discovered project", async () => {
	const { login, fetch } = setup();
	fetch
		.mockResolvedValueOnce(Response.json(records.exchange))
		.mockResolvedValueOnce(Response.json({ cloudaicompanionProject: "string-project" }))
		.mockResolvedValueOnce(Response.json({ email: 42 }));
	const saved = await login();
	expect(saved).toMatchObject({ projectId: "string-project" });
	expect(saved).not.toHaveProperty("email", 42);
});
