import {
	createModels,
	createProvider,
	InMemoryModelsStore,
	type Model,
	type ModelsPublication,
	type Provider,
	type RefreshModelsContext,
} from "@earendil-works/pi-ai";
import { brandEnvNames } from "../src/core/brand.ts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VERSION } from "../src/config.ts";
import {
	FORK_ONLY_BUILTIN_PROVIDERS,
	REMOTE_CATALOG_MODEL_TYPES,
	remoteCatalogServesProvider,
	withRemoteCatalog,
} from "../src/core/remote-catalog-provider.ts";

const neverAbortedSignal = new AbortController().signal;

function model(id: string): Model<"openai-completions"> {
	return {
		id,
		name: id,
		api: "openai-completions",
		provider: "test-provider",
		baseUrl: "https://example.test/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1000,
		maxTokens: 100,
	};
}

function testProvider(localGeneratedAt?: number) {
	return withRemoteCatalog(
		createProvider({
			id: "test-provider",
			auth: { apiKey: { name: "Test", resolve: async () => ({ auth: {} }) } },
			models: [model("static")],
			api: {
				stream: () => {
					throw new Error("not used");
				},
				streamSimple: () => {
					throw new Error("not used");
				},
			},
		}),
		"https://pi.dev",
		localGeneratedAt,
	);
}

async function refreshProvider(
	provider: Provider,
	store: InMemoryModelsStore,
	overrides: Partial<Pick<RefreshModelsContext, "allowNetwork" | "force" | "signal">> = {},
): Promise<void> {
	const publish = async (publication: ModelsPublication): Promise<boolean> => {
		if (publication.persist === null) await store.delete(provider.id);
		else if (publication.persist !== undefined) await store.write(provider.id, publication.persist);
		publication.update?.();
		return true;
	};
	await provider.refreshModels?.({
		credential: { type: "api_key" },
		stored: await store.read(provider.id),
		publish,
		allowNetwork: overrides.allowNetwork ?? true,
		force: overrides.force,
		signal: overrides.signal ?? neverAbortedSignal,
	});
}

afterEach(() => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});

beforeEach(() => {
	for (const name of brandEnvNames("SKIP_STARTUP_MODEL_CATALOG_REFRESH")) vi.stubEnv(name, undefined);
});

describe("remoteCatalogServesProvider", () => {
	it("excludes fork-only builtin providers under the default catalog base URL", () => {
		expect(remoteCatalogServesProvider("opengateway")).toBe(false);
		expect(remoteCatalogServesProvider("alibaba-token-plan")).toBe(false);
		expect(remoteCatalogServesProvider("anthropic")).toBe(true);
		expect(remoteCatalogServesProvider("openrouter")).toBe(true);
	});

	it("keeps fork-only providers eligible when a custom catalog base URL is configured", () => {
		for (const providerId of FORK_ONLY_BUILTIN_PROVIDERS) {
			expect(remoteCatalogServesProvider(providerId, "http://127.0.0.1:1")).toBe(true);
			expect(remoteCatalogServesProvider(providerId, "https://catalog.example.test")).toBe(true);
		}
	});
});

describe("remote catalog provider", () => {
	it("parses keyed catalogs, sends version headers, observes the refresh TTL, and supports forced refreshes", async () => {
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
			async () =>
				new Response(JSON.stringify({ dynamic: model("dynamic") }), {
					status: 200,
					headers: { "content-type": "application/json" },
				}),
		);
		const provider = testProvider();
		const store = new InMemoryModelsStore();
		await refreshProvider(provider, store);
		await refreshProvider(provider, store);
		await refreshProvider(provider, store, { force: true });

		expect(provider.getModels().map((entry) => entry.id)).toEqual(["static", "dynamic"]);
		expect((await store.read(provider.id))?.models.map((entry) => entry.id)).toEqual(["dynamic"]);
		expect(fetchSpy).toHaveBeenCalledTimes(2);
		expect(fetchSpy.mock.calls[0]?.[1]?.headers).toMatchObject({
			"User-Agent": expect.stringContaining(`pi/${VERSION}`),
		});
		const requested = new URL(String(fetchSpy.mock.calls[0]?.[0]));
		expect(requested.pathname).toBe("/api/models/providers/test-provider");
		expect(requested.searchParams.get("types")).toBe(REMOTE_CATALOG_MODEL_TYPES.join(","));
	});

	it("overlays image and classifier models and drops unknown model types", async () => {
		vi.spyOn(globalThis, "fetch").mockImplementation(
			async () =>
				new Response(
					JSON.stringify({
						chat: { ...model("chat"), type: "chat" },
						flux: {
							type: "image",
							id: "flux",
							name: "FLUX",
							api: "openrouter-images",
							provider: "test-provider",
							baseUrl: "https://example.test/v1",
							input: ["text"],
							output: ["image"],
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						},
						jev: {
							type: "classifier",
							id: "jev",
							name: "Jev",
							api: "typesafe-system-one",
							provider: "test-provider",
							baseUrl: "https://example.test/v1",
							input: ["text"],
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
							contextWindow: 64000,
						},
						clip: { ...model("clip"), type: "video" },
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				),
		);
		const provider = testProvider();
		const store = new InMemoryModelsStore();
		await refreshProvider(provider, store);

		const models = createModels({ modelsStore: store });
		models.setProvider(provider);
		expect(models.getAllModels("test-provider").map((entry) => entry.id)).toEqual(["static", "chat", "flux", "jev"]);
		expect(models.getModelOfType("image", "test-provider", "flux")?.type).toBe("image");
		expect(models.getModelOfType("classifier", "test-provider", "jev")?.type).toBe("classifier");
		expect(models.getModel("test-provider", "flux")).toBeUndefined();
		const stored = await store.read(provider.id);
		expect(stored?.models.map((entry) => entry.id)).toEqual(["chat", "flux", "jev"]);
	});

	it("prefers the newer of the generated and remote catalogs", async () => {
		const localGeneratedAt = Date.parse("2026-07-23T10:00:00.000Z");
		const newerHeader = new Date(localGeneratedAt + 60_000).toUTCString();
		const responses = [
			new Response(JSON.stringify({ old: model("old") }), {
				headers: { "last-modified": new Date(localGeneratedAt - 60_000).toUTCString() },
			}),
			new Response(JSON.stringify({ newer: model("newer") }), {
				headers: { "last-modified": newerHeader },
			}),
		];
		vi.spyOn(globalThis, "fetch").mockImplementation(async () => responses.shift() as Response);
		const provider = testProvider(localGeneratedAt);
		const store = new InMemoryModelsStore();

		await refreshProvider(provider, store);
		expect(provider.getModels().map((entry) => entry.id)).toEqual(["static", "old"]);

		await refreshProvider(provider, store, { force: true });
		expect(provider.getModels().map((entry) => entry.id)).toEqual(["static", "newer"]);
		expect(await store.read(provider.id)).toMatchObject({ lastModified: Date.parse(newerHeader) });
	});

	it("keeps remote-only ids from an older stored catalog while overlapping rows keep bundled capabilities", async () => {
		const localGeneratedAt = Date.parse("2026-07-23T10:00:00.000Z");
		const provider = testProvider(localGeneratedAt);
		const store = new InMemoryModelsStore();
		await store.write(provider.id, {
			models: [
				{ ...model("remote-only"), provider: "test-provider" },
				{ ...model("static"), provider: "test-provider", contextWindow: 999_999, reasoning: true },
			],
			checkedAt: Date.now(),
			lastModified: localGeneratedAt - 60_000,
		});

		await refreshProvider(provider, store, { allowNetwork: false });

		expect(provider.getModels().map((entry) => entry.id)).toEqual(["static", "remote-only"]);
		expect(provider.getModels().find((entry) => entry.id === "static")).toMatchObject({
			contextWindow: 1000,
			reasoning: false,
		});
	});

	it("revalidates a stored catalog with its etag and keeps the overlay on 304", async () => {
		const responses = [
			new Response(JSON.stringify({ dynamic: model("dynamic") }), {
				headers: { "content-type": "application/json", etag: '"catalog-1"' },
			}),
			new Response(null, { status: 304, headers: { etag: '"catalog-1"' } }),
		];
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => responses.shift() as Response);
		const provider = testProvider();
		const store = new InMemoryModelsStore();

		await refreshProvider(provider, store);
		expect(fetchSpy.mock.calls[0]?.[1]?.headers).not.toHaveProperty("if-none-match");
		expect(await store.read(provider.id)).toMatchObject({ etag: '"catalog-1"' });

		const checkedAt = (await store.read(provider.id))?.checkedAt;
		await refreshProvider(provider, store, { force: true });

		expect(fetchSpy.mock.calls[1]?.[1]?.headers).toMatchObject({ "if-none-match": '"catalog-1"' });
		expect(provider.getModels().map((entry) => entry.id)).toEqual(["static", "dynamic"]);
		const stored = await store.read(provider.id);
		expect(stored?.models.map((entry) => entry.id)).toEqual(["dynamic"]);
		expect(stored?.etag).toBe('"catalog-1"');
		expect(stored?.checkedAt).toBeGreaterThanOrEqual(checkedAt ?? 0);
	});

	it("drops a stale etag when the overlay becomes unavailable", async () => {
		const responses = [
			new Response(JSON.stringify({ dynamic: model("dynamic") }), {
				headers: { "content-type": "application/json", etag: '"catalog-1"' },
			}),
			new Response("not implemented", { status: 501 }),
		];
		vi.spyOn(globalThis, "fetch").mockImplementation(async () => responses.shift() as Response);
		const provider = testProvider();
		const store = new InMemoryModelsStore();

		await refreshProvider(provider, store);
		await refreshProvider(provider, store, { force: true });

		expect((await store.read(provider.id))?.etag).toBeUndefined();
	});

	it("keeps the etag and overlay after a transient failure", async () => {
		const responses = [
			new Response(JSON.stringify({ dynamic: model("dynamic") }), {
				headers: { "content-type": "application/json", etag: '"catalog-1"' },
			}),
			new Response("rate limited", { status: 429 }),
			new Response("rate limited", { status: 429 }),
			new Response("rate limited", { status: 429 }),
			new Response(null, { status: 304, headers: { etag: '"catalog-1"' } }),
		];
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => responses.shift() as Response);
		const provider = testProvider();
		const store = new InMemoryModelsStore();

		await refreshProvider(provider, store);
		await expect(refreshProvider(provider, store, { force: true })).rejects.toThrow(/429/);

		const stored = await store.read(provider.id);
		expect(stored?.etag).toBe('"catalog-1"');
		expect(stored?.models.map((entry) => entry.id)).toEqual(["dynamic"]);

		await refreshProvider(provider, store, { force: true });
		expect(fetchSpy.mock.calls[4]?.[1]?.headers).toMatchObject({ "if-none-match": '"catalog-1"' });
		expect(provider.getModels().map((entry) => entry.id)).toEqual(["static", "dynamic"]);
	});

	it("lets a newer catalog request bypass a stalled older request without stale publication", async () => {
		let calls = 0;
		let markFirstStarted: (() => void) | undefined;
		let finishFirst: ((response: Response) => void) | undefined;
		const firstStarted = new Promise<void>((resolve) => {
			markFirstStarted = resolve;
		});
		const firstResponse = new Promise<Response>((resolve) => {
			finishFirst = resolve;
		});
		vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
			calls++;
			if (calls === 1) {
				markFirstStarted?.();
				return firstResponse;
			}
			return new Response(JSON.stringify({ newer: model("newer") }), {
				headers: { "content-type": "application/json" },
			});
		});
		const provider = testProvider();
		const store = new InMemoryModelsStore();
		const models = createModels({ modelsStore: store });
		models.setProvider(provider);

		const first = models.refresh({ providers: [provider.id], force: true });
		await firstStarted;
		const second = models.refresh({ providers: [provider.id], force: true });
		await second;
		expect(provider.getModels().map((entry) => entry.id)).toEqual(["static", "newer"]);

		finishFirst?.(
			new Response(JSON.stringify({ older: model("older") }), {
				headers: { "content-type": "application/json" },
			}),
		);
		await first;

		expect(provider.getModels().map((entry) => entry.id)).toEqual(["static", "newer"]);
		expect((await store.read(provider.id))?.models.map((entry) => entry.id)).toEqual(["newer"]);
	});

	// omo-desktop-app#9335: the default launch must keep the existing retry and store contract.
	it("without the switch, retries transport errors and leaves the empty store untouched", async () => {
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("refused"));
		const provider = testProvider();
		const store = new InMemoryModelsStore();
		await expect(refreshProvider(provider, store)).rejects.toThrow("refused");
		expect(fetchSpy).toHaveBeenCalledTimes(3);
		expect(await store.read(provider.id)).toBeUndefined();
	});

	it("without the switch, a cold 503 still retries on the next launch and writes only checkedAt and models", async () => {
		const fetchSpy = vi
			.spyOn(globalThis, "fetch")
			.mockImplementation(async () => new Response(null, { status: 503 }));
		const provider = testProvider();
		const store = new InMemoryModelsStore();
		await expect(refreshProvider(provider, store)).rejects.toThrow(/503/);
		expect(await store.read(provider.id)).toEqual({ models: [], checkedAt: expect.any(Number) });
		await expect(refreshProvider(testProvider(), store)).rejects.toThrow(/503/);
		expect(fetchSpy).toHaveBeenCalledTimes(6);
	});

	it.each(["refused", "ENOTFOUND", "TimeoutError"])(
		"limits 20 offline opens after %s and recovers at 61 seconds",
		async (reason) => {
			vi.stubEnv("SENPI_SKIP_STARTUP_MODEL_CATALOG_REFRESH", "1");
			const now = Date.now();
			const clock = vi.spyOn(Date, "now").mockReturnValue(now);
			const network = vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError(reason));
			const store = new InMemoryModelsStore();
			await store.write("test-provider", {
				models: [model("saved")],
				lastModified: 123,
				etag: '"old"',
				checkedAt: now - 5 * 3600000,
			});
			await expect(refreshProvider(testProvider(), store)).rejects.toThrow(reason);
			for (let i = 1; i < 20; i++) {
				clock.mockReturnValue(now + i * 3000);
				await refreshProvider(testProvider(), store);
			}
			expect(network).toHaveBeenCalledTimes(1);
			expect(await store.read("test-provider")).toMatchObject({
				models: [model("saved")],
				etag: '"old"',
				checkedAt: now - 5 * 3600000,
			});
			clock.mockReturnValue(now + 61000);
			network.mockResolvedValueOnce(Response.json([model("online")]));
			const online = testProvider();
			await refreshProvider(online, store);
			expect(network).toHaveBeenCalledTimes(2);
			expect(online.getModels().map(({ id }) => id)).toContain("online");
			await refreshProvider(testProvider(), store);
			expect(network).toHaveBeenCalledTimes(2);
		},
	);

	// omo-desktop-app#9335: a picker that reads a forced result must not spend a second request.
	it.each([
		["success", 1],
		["HTTP 400", 1],
		["HTTP 500", 3],
		["invalid body", 1],
		["disconnect", 3],
	] as const)(
		"honors a forced refresh on the next unforced read after %s (%i attempts)",
		async (outcome, attempts) => {
			vi.stubEnv("SENPI_SKIP_STARTUP_MODEL_CATALOG_REFRESH", "1");
			const store = new InMemoryModelsStore();
			const network = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
				if (outcome === "disconnect") throw new TypeError("disconnected");
				if (outcome === "HTTP 400" || outcome === "HTTP 500")
					return new Response(null, { status: outcome === "HTTP 400" ? 400 : 500 });
				if (outcome === "invalid body") return new Response("not JSON");
				return Response.json([model("forced")]);
			});
			const forced = refreshProvider(testProvider(), store, { force: true });
			if (outcome === "success") await forced;
			else await expect(forced).rejects.toThrow();
			expect(network).toHaveBeenCalledTimes(attempts);
			await refreshProvider(testProvider(), store);
			expect(network).toHaveBeenCalledTimes(attempts);
		},
	);

	it("keeps the retries of a forced refresh with the switch on", async () => {
		vi.stubEnv("SENPI_SKIP_STARTUP_MODEL_CATALOG_REFRESH", "1");
		const network = vi
			.spyOn(globalThis, "fetch")
			.mockRejectedValueOnce(new TypeError("disconnected"))
			.mockImplementation(async () => Response.json([model("forced")]));
		const provider = testProvider();
		await refreshProvider(provider, new InMemoryModelsStore(), { force: true });
		expect(network).toHaveBeenCalledTimes(2);
		expect(provider.getModels().map(({ id }) => id)).toContain("forced");
	});

	it("pauses later unforced requests after a transport failure without lastModified, while force retries at once", async () => {
		vi.stubEnv("SENPI_SKIP_STARTUP_MODEL_CATALOG_REFRESH", "1");
		const failure = new TypeError("fetch failed");
		const fetchSpy = vi
			.spyOn(globalThis, "fetch")
			.mockRejectedValueOnce(failure)
			.mockResolvedValue(
				new Response(JSON.stringify({ dynamic: model("dynamic") }), {
					headers: { "content-type": "application/json" },
				}),
			);
		const provider = testProvider();
		const store = new InMemoryModelsStore();

		await expect(refreshProvider(provider, store)).rejects.toThrow("fetch failed");
		const stored = await store.read(provider.id);
		expect(stored).toMatchObject({ transportFailedAt: expect.any(Number) });
		expect(stored).not.toHaveProperty("checkedAt");
		expect(stored).not.toHaveProperty("lastModified");
		expect(fetchSpy).toHaveBeenCalledTimes(1);

		await refreshProvider(provider, store);
		expect(fetchSpy).toHaveBeenCalledTimes(1);

		await refreshProvider(provider, store, { force: true });
		expect(fetchSpy).toHaveBeenCalledTimes(2);
		expect(provider.getModels().map((entry) => entry.id)).toEqual(["static", "dynamic"]);
		expect((await store.read(provider.id))?.models.map((entry) => entry.id)).toEqual(["dynamic"]);
	});

	it("pauses four hours after a failed request without lastModified and resumes after it", async () => {
		vi.stubEnv("SENPI_SKIP_STARTUP_MODEL_CATALOG_REFRESH", "1");
		const response = () => new Response("bad request", { status: 400 });
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => response());
		const provider = testProvider();
		const store = new InMemoryModelsStore();

		await expect(refreshProvider(provider, store)).rejects.toThrow(/400/);
		expect(fetchSpy).toHaveBeenCalledTimes(1);
		expect(await store.read(provider.id)).toMatchObject({
			checkedAt: expect.any(Number),
		});
		expect(await store.read(provider.id)).not.toHaveProperty("lastModified");

		await refreshProvider(provider, store);
		expect(fetchSpy).toHaveBeenCalledTimes(1);

		const failed = await store.read(provider.id);
		expect(failed).toBeDefined();
		await store.write(provider.id, {
			...failed,
			models: failed?.models ?? [],
			checkedAt: Date.now() - 3 * 60 * 60_000,
		});
		await refreshProvider(provider, store);
		expect(fetchSpy).toHaveBeenCalledTimes(1);
		await store.write(provider.id, {
			...failed,
			models: failed?.models ?? [],
			checkedAt: Date.now() - 4 * 60 * 60_000,
		});
		await expect(refreshProvider(provider, store)).rejects.toThrow(/400/);
		expect(fetchSpy).toHaveBeenCalledTimes(2);
	});

	it("keeps the four-hour pause after a failed request even when a cached lastModified exists", async () => {
		vi.stubEnv("SENPI_SKIP_STARTUP_MODEL_CATALOG_REFRESH", "1");
		const fetchSpy = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ dynamic: model("dynamic") }), {
					headers: {
						"content-type": "application/json",
						etag: '"catalog-1"',
						"last-modified": new Date(Date.now() + 86_400_000).toUTCString(),
					},
				}),
			)
			.mockImplementation(async () => new Response("bad request", { status: 400 }));
		const provider = testProvider();
		const store = new InMemoryModelsStore();

		await refreshProvider(provider, store);
		await expect(refreshProvider(provider, store, { force: true })).rejects.toThrow(/400/);
		expect(fetchSpy).toHaveBeenCalledTimes(2);
		const failed = await store.read(provider.id);
		expect(failed).toMatchObject({ etag: '"catalog-1"' });

		await refreshProvider(provider, store);
		expect(fetchSpy).toHaveBeenCalledTimes(2);

		expect(failed).toBeDefined();
		await store.write(provider.id, {
			...failed,
			models: failed?.models ?? [],
			checkedAt: Date.now() - 3 * 60 * 60_000,
		});
		await refreshProvider(provider, store);
		expect(fetchSpy).toHaveBeenCalledTimes(2);
		await store.write(provider.id, {
			...failed,
			models: failed?.models ?? [],
			checkedAt: Date.now() - 4 * 60 * 60_000,
		});
		await expect(refreshProvider(provider, store)).rejects.toThrow(/400/);
		expect(fetchSpy).toHaveBeenCalledTimes(3);
		expect(provider.getModels().map((entry) => entry.id)).toEqual(["static", "dynamic"]);
	});

	it("pauses after an invalid catalog body and retries immediately only when forced", async () => {
		vi.stubEnv("SENPI_SKIP_STARTUP_MODEL_CATALOG_REFRESH", "1");
		const fetchSpy = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValueOnce(
				new Response("not json", { status: 200, headers: { "content-type": "application/json" } }),
			)
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ dynamic: model("dynamic") }), {
					status: 200,
					headers: { "content-type": "application/json" },
				}),
			);
		const provider = testProvider();
		const store = new InMemoryModelsStore();

		await expect(refreshProvider(provider, store)).rejects.toThrow();
		expect(await store.read(provider.id)).toMatchObject({
			checkedAt: expect.any(Number),
		});
		await refreshProvider(provider, store);
		expect(fetchSpy).toHaveBeenCalledTimes(1);

		await refreshProvider(provider, store, { force: true });
		expect(fetchSpy).toHaveBeenCalledTimes(2);
		expect(provider.getModels().map((entry) => entry.id)).toEqual(["static", "dynamic"]);
		expect((await store.read(provider.id))?.models.map((entry) => entry.id)).toEqual(["dynamic"]);
	});

	it("treats unimplemented pi.dev catalog routes as an unavailable overlay", async () => {
		vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("not implemented", { status: 501 }));
		const provider = testProvider();
		const store = new InMemoryModelsStore();

		await expect(refreshProvider(provider, store)).resolves.toBeUndefined();
		expect(provider.getModels().map((entry) => entry.id)).toEqual(["static"]);
		expect(await store.read(provider.id)).toMatchObject({ models: [], checkedAt: expect.any(Number) });
	});
});
