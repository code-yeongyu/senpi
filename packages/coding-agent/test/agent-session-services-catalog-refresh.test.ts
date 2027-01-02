import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brandEnvNames } from "../src/core/brand.ts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAgentSessionServices } from "../src/core/agent-session-services.ts";

const NEW_ID = "catalog-background-refresh-new-model";

function catalogFetch(): ReturnType<typeof vi.fn> {
	return vi.fn(async (input: Parameters<typeof fetch>[0]) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		if (url.pathname !== "/api/models/providers/anthropic") return new Response(null, { status: 404 });
		return Response.json(
			[
				{
					id: NEW_ID,
					name: "New model",
					api: "anthropic-messages",
					provider: "anthropic",
					baseUrl: "https://api.anthropic.com",
					reasoning: true,
					input: ["text"],
					cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 200000,
					maxTokens: 8192,
				},
			],
			{ headers: { "last-modified": new Date(Date.now() + 86_400_000).toUTCString() } },
		);
	});
}

beforeEach(() => {
	for (const name of brandEnvNames("SKIP_STARTUP_MODEL_CATALOG_REFRESH")) vi.stubEnv(name, undefined);
});

describe("createAgentSessionServices background catalog refresh", () => {
	const dirs: string[] = [];
	afterEach(() => {
		vi.unstubAllEnvs();
		vi.unstubAllGlobals();
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	// The network pass only fetches catalogs for providers holding a credential.
	async function services() {
		vi.stubEnv("ANTHROPIC_API_KEY", "test-key");
		const dir = mkdtempSync(join(tmpdir(), "senpi-catalog-bg-"));
		dirs.push(dir);
		return createAgentSessionServices({ cwd: dir, agentDir: join(dir, "agent") });
	}

	it("lists a model id served only by the remote catalog once the refresh settles", async () => {
		vi.stubEnv("PI_OFFLINE", undefined);
		const fetchMock = catalogFetch();
		vi.stubGlobal("fetch", fetchMock);
		const result = await services();
		await result.catalogRefresh;
		expect(fetchMock).toHaveBeenCalled();
		expect(result.modelRegistry.getAll().map((model) => model.id)).toContain(NEW_ID);
	});

	it("isolates a throwing change listener and still sends the visible update", async () => {
		vi.stubEnv("PI_OFFLINE", undefined);
		vi.stubEnv("SENPI_SKIP_STARTUP_MODEL_CATALOG_REFRESH", "1");
		vi.stubGlobal("fetch", catalogFetch());
		const { modelRuntime } = await services();
		const next = vi.fn();
		modelRuntime.onModelCatalogChanged(() => {
			throw new Error("listener probe");
		});
		modelRuntime.onModelCatalogChanged(next);
		expect(await modelRuntime.requestModelCatalogRefresh()).toBe(true);
		expect(next).toHaveBeenCalledOnce();
	});

	it("does not announce image-only catalog changes to the chat picker", async () => {
		vi.stubEnv("PI_OFFLINE", undefined);
		vi.stubEnv("SENPI_SKIP_STARTUP_MODEL_CATALOG_REFRESH", "1");
		vi.stubGlobal(
			"fetch",
			vi.fn(async () =>
				Response.json([
					{
						type: "image",
						id: "image-only",
						name: "Image",
						provider: "anthropic",
						api: "openrouter-images",
						baseUrl: "https://example.test",
						input: ["text"],
						output: ["image"],
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					},
				]),
			),
		);
		const { modelRuntime } = await services();
		await modelRuntime.getAvailable();
		const changed = vi.fn();
		modelRuntime.onModelCatalogChanged(changed);
		await modelRuntime.requestModelCatalogRefresh();
		expect(modelRuntime.getAllModels().some((model) => model.id === "image-only")).toBe(true);
		expect(changed).not.toHaveBeenCalled();
	});

	it("never fetches under PI_OFFLINE", async () => {
		vi.stubEnv("PI_OFFLINE", "1");
		const fetchMock = catalogFetch();
		vi.stubGlobal("fetch", fetchMock);
		const result = await services();
		await result.catalogRefresh;
		expect(fetchMock).not.toHaveBeenCalled();
		expect(result.modelRegistry.getAll().map((model) => model.id)).not.toContain(NEW_ID);
	});

	it("stays quiet at standalone session start when the startup switch is set, and refreshes on request", async () => {
		vi.stubEnv("PI_OFFLINE", undefined);
		vi.stubEnv("SENPI_SKIP_STARTUP_MODEL_CATALOG_REFRESH", "1");
		const fetchMock = catalogFetch();
		vi.stubGlobal("fetch", fetchMock);
		const result = await services();
		await result.catalogRefresh;
		expect(fetchMock).not.toHaveBeenCalled();
		expect(result.modelRegistry.getAll().map((model) => model.id)).not.toContain(NEW_ID);

		expect(await result.modelRuntime.requestModelCatalogRefresh()).toBe(true);
		expect(fetchMock).toHaveBeenCalled();
		expect(result.modelRegistry.getAll().map((model) => model.id)).toContain(NEW_ID);
	});
});
