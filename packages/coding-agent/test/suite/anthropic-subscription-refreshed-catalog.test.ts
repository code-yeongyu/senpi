// omo#17694: the subscription lists the refreshed anthropic catalog, not only the one bundled at build time.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAgentSessionServices } from "../../src/core/agent-session-services.ts";
import { emptyCredential } from "../../src/core/extensions/builtin/anthropic-subscription/accounts.ts";
import { CLAUDE_SDK_OAUTH_API_ID } from "../../src/core/extensions/builtin/anthropic-subscription/api-id.ts";
import {
	ANTHROPIC_SUBSCRIPTION_PROVIDER_ID,
	registerAnthropicSubscriptionExtension,
} from "../../src/core/extensions/builtin/anthropic-subscription/index.ts";
import {
	_resetLongContextForTesting,
	markLongContextRefused,
} from "../../src/core/extensions/builtin/anthropic-subscription/long-context.ts";
import { buildAnthropicSubscriptionQueryOptions } from "../../src/core/extensions/builtin/anthropic-subscription/options.ts";
import type { ExtensionAPI } from "../../src/core/extensions/types.ts";
import { ModelRuntime } from "../../src/core/model-runtime.ts";
import type { ProviderConfigInput } from "../../src/core/provider-composer.ts";
import { updateModelCatalogs } from "../../src/engine/models.ts";

/** An id and family no senpi release names, so nothing but the served row can describe it. */
const NEW_ID = "claude-novella-9";
const SERVED_ROW = {
	id: NEW_ID,
	name: "Claude Novella 9",
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "https://catalog-supplied.example.test",
	reasoning: true,
	input: ["text", "image"],
	cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
	contextWindow: 1_000_000,
	maxTokens: 128_000,
	thinkingLevelMap: { off: null, minimal: null, xhigh: "xhigh", max: "max" },
	compat: { forceAdaptiveThinking: true },
};

let directory: string;
let agentDir: string;

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "senpi-17694-"));
	agentDir = join(directory, "agent");
	mkdirSync(agentDir);
	_resetLongContextForTesting(join(directory, "long-context.json"));
	const account = {
		name: "test",
		refresh: "test-refresh",
		access: "test-access",
		expires: Date.now() + 86_400_000,
		source: "login",
	};
	writeFileSync(
		join(agentDir, "auth.json"),
		JSON.stringify({ [ANTHROPIC_SUBSCRIPTION_PROVIDER_ID]: { ...emptyCredential(), accounts: [account] } }),
		{ mode: 0o600 },
	);
	vi.stubEnv("PI_OFFLINE", undefined);
});

afterEach(() => {
	_resetLongContextForTesting();
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	rmSync(directory, { recursive: true, force: true });
});

/** The catalog host: it serves `anthropic` and, like the real one, answers 404 for the subscription's own id. */
function serveCatalog() {
	const fetchMock = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		if (url.pathname !== "/api/models/providers/anthropic") return new Response(null, { status: 404 });
		return Response.json([SERVED_ROW], { headers: { "last-modified": new Date().toUTCString() } });
	});
	vi.stubGlobal("fetch", fetchMock);
	return fetchMock;
}

async function refreshedServices() {
	const services = await createAgentSessionServices({ cwd: directory, agentDir });
	await services.catalogRefresh;
	return services;
}

type Services = Awaited<ReturnType<typeof refreshedServices>>;

function subscriptionModel(services: Services, id = NEW_ID): Model<Api> | undefined {
	return services.modelRuntime.getModel(ANTHROPIC_SUBSCRIPTION_PROVIDER_ID, id);
}

describe("anthropic-subscription refreshed catalog (omo#17694)", () => {
	it("lists a model only the refreshed anthropic catalog has, on the subscription's own API", async () => {
		serveCatalog();
		const services = await refreshedServices();

		expect(subscriptionModel(services)).toMatchObject({
			name: SERVED_ROW.name,
			api: CLAUDE_SDK_OAUTH_API_ID,
			baseUrl: CLAUDE_SDK_OAUTH_API_ID,
			contextWindow: SERVED_ROW.contextWindow,
			maxTokens: SERVED_ROW.maxTokens,
		});
		expect(services.modelRegistry.getAvailable().map((model) => `${model.provider}/${model.id}`)).toContain(
			`${ANTHROPIC_SUBSCRIPTION_PROVIDER_ID}/${NEW_ID}`,
		);
	});

	it("lists the model after `update --models`, before any session has refreshed", async () => {
		serveCatalog();
		await expect(updateModelCatalogs({ agentDir })).resolves.toMatchObject({ kind: "ok" });
		vi.stubEnv("PI_OFFLINE", "1");

		expect(subscriptionModel(await refreshedServices())).toBeDefined();
	});

	it("keeps the model on the next start without network", async () => {
		serveCatalog();
		await refreshedServices();
		vi.stubEnv("PI_OFFLINE", "1");
		const offlineFetch = serveCatalog();

		const restarted = await refreshedServices();

		expect(offlineFetch).not.toHaveBeenCalled();
		expect(subscriptionModel(restarted)).toBeDefined();
	});

	/** The live runtime with only this extension registered, after one refresh. */
	async function refreshedRuntime() {
		serveCatalog();
		const runtime = await ModelRuntime.create({
			authPath: join(agentDir, "auth.json"),
			modelsPath: join(agentDir, "models.json"),
		});
		registerAnthropicSubscriptionExtension({
			cwd: directory,
			registerProvider: (name: string, config: ProviderConfigInput) => void runtime.registerProvider(name, config),
			registerCommand: () => {},
			registerFlag: () => {},
			getFlag: () => undefined,
			on: () => {},
		} as unknown as ExtensionAPI);
		await runtime.refresh({ allowNetwork: true });
		return runtime;
	}

	it("keeps the model listed while a later refresh is still waiting for the catalog host", async () => {
		const runtime = await refreshedRuntime();
		const asked = Promise.withResolvers<void>();
		const answer = Promise.withResolvers<Response>();
		vi.stubGlobal("fetch", () => {
			asked.resolve();
			return answer.promise;
		});

		const refresh = runtime.refresh({ allowNetwork: true, force: true });
		await asked.promise;
		const listed = runtime.getAvailableSnapshot().map((model) => model.id);
		answer.resolve(new Response(null, { status: 404 }));
		await refresh;

		expect(listed).toContain(NEW_ID);
	});

	it("keeps the model while a refused 1M window re-registers the provider", async () => {
		const runtime = await refreshedRuntime();

		markLongContextRefused();

		const window = (id: string) => runtime.getModel(ANTHROPIC_SUBSCRIPTION_PROVIDER_ID, id)?.contextWindow;
		expect(window(NEW_ID)).toBe(SERVED_ROW.contextWindow);
		expect(window("claude-opus-4-6")).toBe(200_000);
	});

	it("asks Claude Code for the plain id with the thinking shape the served row declares", async () => {
		serveCatalog();
		const model = subscriptionModel(await refreshedServices());
		if (!model) throw new Error(`${NEW_ID} is not listed`);

		const options = buildAnthropicSubscriptionQueryOptions({
			model,
			context: { messages: [] },
			streamOptions: { reasoning: "xhigh" },
			cwd: directory,
			providerSettings: {},
			authLane: "oauth-slots",
		});

		expect(options.model).toBe(NEW_ID);
		expect(options.thinking).toEqual({ type: "adaptive", display: "summarized" });
		expect(options.effort).toBe("xhigh");
		expect(options.maxThinkingTokens).toBeUndefined();
	});
});
