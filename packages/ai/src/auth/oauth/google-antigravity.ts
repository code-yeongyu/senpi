// Adapted from pi-mono 40c6eabb, packages/ai/src/utils/oauth/google-antigravity.ts. See NOTICE.
// Only for a host with its own Google authorization for Cloud Code. Never import agy credentials.
import { CLOUD_CODE_PROD, CLOUD_CODE_DAILY } from "../../google-cloud-code-endpoints.ts";
import { OAuthReauthorizationRequiredError, OAuthTokenEndpointError } from "../../utils/oauth-refresh-error.ts";
import type { SecretStore } from "../secret-store.ts";
import type { OAuthAuth, OAuthCredential } from "../types.ts";
import { startOAuthCallbackServer, waitForCallbackOrManualInput } from "./callback-server.ts";
import { handles } from "./google-keyring.ts";
import { generatePKCE } from "./pkce.ts";

export interface GoogleAntigravityOptions {
	client: { clientId: string; clientSecret: string };
	secretStore: SecretStore;
	userAgent: string;
}
interface Tokens {
	access: string;
	refresh: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Never include a token endpoint's raw response in a sign-in error.
async function responseObject(response: Response) {
	const body: unknown = await response.json().catch(() => undefined);
	return isRecord(body) ? body : undefined;
}

const NAME = "Google Antigravity";
const PREFIX = "google-antigravity:";
function scopes() {
	return ["cloud-platform", "userinfo.email", "userinfo.profile", "cclog", "experimentsandconfigs"].map(
		(scope) => "https://www.googleapis.com/auth/" + scope,
	);
}
function bounded(signal: AbortSignal) {
	return AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
}

async function discoverProject(headers: Record<string, string>, signal: AbortSignal) {
	const metadata = { ideType: "IDE_UNSPECIFIED", platform: "PLATFORM_UNSPECIFIED", pluginType: "GEMINI" };
	for (const host of [CLOUD_CODE_PROD, CLOUD_CODE_DAILY]) {
		const response = await fetch(host + "/v1internal:loadCodeAssist", {
			method: "POST",
			headers: { ...headers, "Content-Type": "application/json", "Client-Metadata": JSON.stringify(metadata) },
			body: JSON.stringify({ metadata }),
			signal: bounded(signal),
			redirect: "error",
		});
		if (response.status === 401 || response.status === 403) break;
		if (!response.ok) continue;
		const project = (await responseObject(response))?.cloudaicompanionProject;
		const id = isRecord(project) ? project.id : project;
		if (typeof id === "string" && id.trim()) return id.trim();
	}
	throw new Error("Google did not return an eligible Cloud Code project for this account and client.");
}

async function exchange(
	client: GoogleAntigravityOptions["client"],
	fields:
		| {
				readonly grant_type: "authorization_code";
				readonly code: string;
				readonly code_verifier: string;
				readonly redirect_uri: string;
		  }
		| { readonly grant_type: "refresh_token"; readonly refresh_token: string },
	signal: AbortSignal,
) {
	const response = await fetch("https://oauth2.googleapis.com/token", {
		method: "POST",
		body: new URLSearchParams({ client_id: client.clientId, client_secret: client.clientSecret, ...fields }),
		signal: bounded(signal),
		redirect: "error",
	});
	const data = await responseObject(response);
	if (data?.error === "invalid_grant") throw new OAuthReauthorizationRequiredError("invalid_grant", response.status);
	if (
		!response.ok ||
		typeof data?.access_token !== "string" ||
		!data.access_token.trim() ||
		typeof data.expires_in !== "number" ||
		!Number.isFinite(data.expires_in) ||
		data.expires_in <= 0
	) {
		throw new OAuthTokenEndpointError(
			"Google Antigravity token exchange failed (HTTP " + response.status + ")",
			response.status,
		);
	}
	if (
		data.scope !== undefined &&
		(typeof data.scope !== "string" ||
			!data.scope.split(" ").includes("https://www.googleapis.com/auth/cloud-platform"))
	) {
		throw new Error("Google did not grant the Cloud Platform scope required for Cloud Code.");
	}
	// Rotation is optional on renewal (RFC 6749 §6). A present but malformed replacement must still fail.
	const refresh =
		fields.grant_type === "refresh_token" && data.refresh_token === undefined
			? fields.refresh_token
			: data.refresh_token;
	if (typeof refresh !== "string" || !refresh.trim())
		throw new Error("Google did not issue a refresh token. Sign in again.");
	// The registry already refreshes five minutes before expiry.
	return { tokens: { access: data.access_token, refresh }, expires: Date.now() + data.expires_in * 1000 };
}

export function createGoogleAntigravityOAuth({ client, secretStore, userAgent }: GoogleAntigravityOptions): OAuthAuth {
	async function read(credential: OAuthCredential) {
		const { keyringId, projectId } = credential;
		if (
			credential.clientId !== client.clientId ||
			typeof projectId !== "string" ||
			!projectId ||
			typeof keyringId !== "string" ||
			!keyringId
		)
			throw new OAuthReauthorizationRequiredError("invalid_grant", 401);
		const raw = await secretStore.get(PREFIX + keyringId);
		let saved: unknown;
		try {
			saved = raw ? JSON.parse(raw) : {};
		} catch {
			throw new OAuthReauthorizationRequiredError("invalid_refresh_token", 401);
		}
		if (
			!isRecord(saved) ||
			typeof saved.access !== "string" ||
			!saved.access ||
			typeof saved.refresh !== "string" ||
			!saved.refresh
		)
			throw new OAuthReauthorizationRequiredError("invalid_refresh_token", 401);
		return { keyringId, projectId, access: saved.access, refresh: saved.refresh };
	}
	async function save(keyringId: string, tokens: Tokens) {
		const opaque = await handles(keyringId, tokens);
		await secretStore.set(PREFIX + keyringId, JSON.stringify(tokens));
		return opaque;
	}
	return {
		name: NAME,
		isSubscription: true,
		async login(interaction) {
			const { signal } = interaction;
			const { verifier, challenge } = await generatePKCE();
			const state = crypto.randomUUID();
			async function finish(code: string): Promise<OAuthCredential> {
				const { tokens, expires } = await exchange(
					client,
					{ code, code_verifier: verifier, grant_type: "authorization_code", redirect_uri: callback.redirectUri },
					signal,
				);
				const headers = { Authorization: "Bearer " + tokens.access, "User-Agent": userAgent };
				const projectId = await discoverProject(headers, signal);
				let email: string | undefined;
				try {
					const response = await fetch("https://www.googleapis.com/oauth2/v1/userinfo?alt=json", {
						headers,
						signal: bounded(signal),
						redirect: "error",
					});
					if (response.ok) {
						const profile = await responseObject(response);
						if (typeof profile?.email === "string" && profile.email.trim()) email = profile.email;
					}
				} catch {
					/* Account display metadata is optional. */
				}
				signal.throwIfAborted();
				const keyringId = crypto.randomUUID();
				return {
					type: "oauth",
					clientId: client.clientId,
					keyringId,
					projectId,
					email,
					expires,
					...(await save(keyringId, tokens)),
				};
			}
			const callback = await startOAuthCallbackServer({
				providerName: NAME,
				host: "127.0.0.1",
				port: 0,
				path: "/oauth-callback",
				state,
				signal,
				timeoutMs: 600_000,
				complete: finish,
			});
			try {
				const params = new URLSearchParams({
					client_id: client.clientId,
					response_type: "code",
					redirect_uri: callback.redirectUri,
					scope: scopes().join(" "),
					code_challenge: challenge,
					code_challenge_method: "S256",
					state,
					access_type: "offline",
					prompt: "consent",
				});
				interaction.notify({
					type: "info",
					message:
						"Only continue if Google has authorized this app for direct Cloud Code access. Google receives your prompts and tool results and charges your account quota. Do not paste agy credentials.",
				});
				interaction.notify({ type: "auth_url", url: "https://accounts.google.com/o/oauth2/v2/auth?" + params });
				const result = await waitForCallbackOrManualInput(interaction, callback, {
					message: "Finish Google sign-in in your browser, or paste the final redirect URL.",
					placeholder: callback.redirectUri,
				});
				if (result.type === "callback") return result.value;
				const url = new URL(result.input.trim());
				if (url.searchParams.get("state") !== state) throw new Error("Google sign-in state mismatch");
				if (url.origin + url.pathname !== callback.redirectUri || url.searchParams.has("error"))
					throw new Error("Google sign-in failed");
				const code = url.searchParams.get("code");
				if (!code) throw new Error("Google sign-in did not return a code");
				return await finish(code);
			} finally {
				callback.close();
			}
		},
		async refresh(credential, signal) {
			const old = await read(credential);
			const { tokens, expires } = await exchange(
				client,
				{ grant_type: "refresh_token", refresh_token: old.refresh },
				signal,
			);
			signal.throwIfAborted();
			return { ...credential, expires, ...(await save(old.keyringId, tokens)) };
		},
		async toAuth(credential) {
			const { access, projectId } = await read(credential);
			return { apiKey: JSON.stringify({ token: access, projectId }) };
		},
		async revoke(credential) {
			if (typeof credential.keyringId === "string") await secretStore.delete(PREFIX + credential.keyringId);
			return { status: "remote_revocation_unconfirmed" };
		},
	};
}
