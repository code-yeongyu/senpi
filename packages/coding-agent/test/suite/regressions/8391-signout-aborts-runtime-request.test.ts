/**
 * senpi#8391: signing out one ChatGPT account must interrupt a coding-agent turn already running on that account
 * before its token is revoked, and leave turns on other accounts running. Coding-agent requests dispatch through
 * `ModelRuntime.prepareRequest` (the credential rotation lane), not `Models.stream`, so they must carry the same
 * per-account sign-out abort signal. Real pool selection and the real Responses adapter; only HTTP is replaced.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessageEventStream } from "@earendil-works/pi-ai";
import { afterEach, expect, it, vi } from "vitest";
import { AuthStorage } from "../../../src/core/auth-storage.ts";
import { ModelRuntime } from "../../../src/core/model-runtime.ts";

const PROVIDER = "chatgpt-subscription";
const DISCOVERY = "https://auth.openai.com/.well-known/openid-configuration";
const REVOCATION = "https://auth.openai.com/oauth/revoke";

function account(name: string) {
	return {
		type: "oauth" as const,
		name,
		route: "siwc" as const,
		issuer: "https://auth.openai.com",
		subject: name,
		clientId: "oaiapp_synthetic",
		scopes: ["chatgpt.tokens.use.direct"],
		access: `synthetic.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: name } })).toString("base64url")}.signature`,
		refresh: `${name}-refresh`,
		expires: 4_102_444_800_000,
	};
}

let agentDir: string | undefined;
afterEach(() => {
	vi.unstubAllGlobals();
	if (agentDir) rmSync(agentDir, { recursive: true, force: true });
	agentDir = undefined;
});

async function settle(stream: AssistantMessageEventStream): Promise<void> {
	for await (const event of stream) if (event.type === "done" || event.type === "error") return;
}

it("aborts the signed-out account's running turn before the revocation POST and keeps other accounts' turns", async () => {
	agentDir = mkdtempSync(join(tmpdir(), "senpi-8391-"));
	const { name: _flatName, ...flat } = account("work");
	const credentials = AuthStorage.inMemory({
		[PROVIDER]: { ...flat, accounts: [account("work"), account("personal")] },
	});
	const runtime = await ModelRuntime.create({ credentials, modelsPath: null, agentDir, allowModelNetwork: false });
	const model = runtime.getProvider(PROVIDER)?.getModels()[0];
	if (!model) throw new Error("chatgpt-subscription has no model");

	const bearers = new Map(["work", "personal"].map((name) => [`Bearer ${account(name).access}`, name]));
	const dispatched: PromiseWithResolvers<{ account: string | undefined; signal: AbortSignal }>[] = [];
	const atRevocation = Promise.withResolvers<{ work: boolean; personal: boolean }>();
	const signals = new Map<string, AbortSignal>();
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
			const url = input instanceof Request ? input.url : String(input);
			if (url === DISCOVERY) return Response.json({ revocation_endpoint: REVOCATION });
			if (url === REVOCATION) {
				expect(new URLSearchParams(String(init?.body)).get("token")).toBe("work-refresh");
				atRevocation.resolve({
					work: signals.get("work")?.aborted ?? false,
					personal: signals.get("personal")?.aborted ?? false,
				});
				return new Response(null, { status: 200 });
			}
			const signal = init?.signal;
			if (!signal) throw new Error(`request to ${url} carries no cancellation signal`);
			dispatched
				.shift()
				?.resolve({ account: bearers.get(new Headers(init?.headers).get("authorization") ?? ""), signal });
			const streamsUntilCancelled = new ReadableStream<Uint8Array>({
				start(controller) {
					signal.addEventListener("abort", () => controller.error(signal.reason), { once: true });
				},
			});
			return new Response(streamsUntilCancelled, { headers: { "content-type": "text/event-stream" } });
		}),
	);

	const turnOn = async (name: string, cancel: AbortController) => {
		await credentials.modify(PROVIDER, async (current) => {
			if (!current) throw new Error("credential not found");
			return { ...current, pinned: name };
		});
		const sent = Promise.withResolvers<{ account: string | undefined; signal: AbortSignal }>();
		dispatched.push(sent);
		const stream = runtime.stream(
			model,
			{ messages: [{ role: "user", content: `turn on ${name}`, timestamp: 1 }] },
			{ transport: "sse", maxRetries: 0, signal: cancel.signal },
		);
		const request = await sent.promise;
		expect(request.account).toBe(name);
		signals.set(name, request.signal);
		return stream;
	};
	const workCancel = new AbortController();
	const personalCancel = new AbortController();
	const work = await turnOn("work", workCancel);
	const personal = await turnOn("personal", personalCancel);
	expect(signals.get("work")?.aborted).toBe(false);
	expect(signals.get("personal")?.aborted).toBe(false);

	const { revocation } = await runtime.logoutProvider(PROVIDER, { slotId: "work" });
	expect(revocation?.status).toBe("revoked");
	expect(await atRevocation.promise).toEqual({ work: true, personal: false });
	expect(signals.get("personal")?.aborted).toBe(false);

	await settle(work);
	personalCancel.abort();
	await settle(personal);
});
