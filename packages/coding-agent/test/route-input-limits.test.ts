import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeTempDir } from "../../../scripts/vitest-temp.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";
import { ROUTE_INPUT_LIMIT_TTL_MS, RouteInputLimits } from "../src/core/route-input-limits.ts";

const ASTRA = "gpt-6.3-astra";

const route = (over: Partial<Model<Api>> = {}): Model<Api> =>
	({
		id: ASTRA,
		provider: "router",
		baseUrl: "http://router.test/v1",
		contextWindow: 600_000,
		...over,
	}) as Model<Api>;

describe("the input limits of routes", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	const loaded = async (path: string) => {
		const limits = new RouteInputLimits(path);
		await limits.load();
		return limits;
	};
	const limitsPath = () => join(makeTempDir("route-limits-"), "route-input-limits.json");

	it("lower the window of the route that refused, and of no other", async () => {
		const limits = new RouteInputLimits(undefined);
		const refused = route();
		expect(await limits.learn(refused, 272_000)).toBe(true);
		expect(refused.contextWindow).toBe(600_000);

		const sized = limits.sizedAll([
			route(),
			route({ provider: "openai" }),
			route({ baseUrl: "http://other.test/v1" }),
			route({ id: "gpt-6-sol" }),
		]);
		expect(sized.map((model) => model.contextWindow)).toEqual([272_000, 600_000, 600_000, 600_000]);
	});

	it("stay in the runtime that learned them, although catalog models are shared", async () => {
		const runtime = async (providers: Record<string, unknown> = {}) => {
			const directory = makeTempDir("route-runtime-");
			const modelsPath = join(directory, "models.json");
			writeFileSync(modelsPath, JSON.stringify({ providers }));
			return ModelRuntime.create({ modelsPath, authPath: join(directory, "auth.json"), allowModelNetwork: false });
		};
		const first = await runtime();
		const window = (from: ModelRuntime, provider = "openai") => from.getModel(provider, ASTRA)?.contextWindow;
		const configured = window(first);
		const refused = first.getModels("openai").find((model) => model.id === ASTRA);
		expect(refused && (await first.routeInputLimits.learn(refused, 272_000))).toBe(true);
		expect(window(first)).toBe(272_000);
		expect(first.getModels("openai").find((model) => model.id === ASTRA)?.contextWindow).toBe(272_000);

		const second = await runtime();
		const router = await runtime({
			router: {
				baseUrl: "http://router.test/v1",
				api: "openai-completions",
				apiKey: "key",
				models: [{ id: ASTRA }],
			},
		});
		expect([window(second), window(router, "router")]).toEqual([configured, configured]);
	});

	it("never raise a window", async () => {
		const limits = new RouteInputLimits(undefined);
		const model = route({ contextWindow: 256_000 });
		expect(await limits.learn(model, 272_000)).toBe(false);
		expect(limits.sized(model)).toBe(model);
	});

	it("outlast a restart and lapse after a day, also for a copy that was lowered", async () => {
		vi.useFakeTimers({ toFake: ["Date"], now: 1_000_000 });
		const path = limitsPath();
		const limits = await loaded(path);
		await limits.learn(route(), 272_000);
		const lowered = { ...limits.sized(route()) };
		expect((await loaded(path)).sized(route()).contextWindow).toBe(272_000);

		vi.setSystemTime(1_000_000 + ROUTE_INPUT_LIMIT_TTL_MS);
		expect(limits.sized(lowered).contextWindow).toBe(600_000);
		expect((await loaded(path)).sized(route()).contextWindow).toBe(600_000);
	});

	it("are gone after forget, also when another process that knew them learns something else", async () => {
		const path = limitsPath();
		const limits = await loaded(path);
		await limits.learn(route(), 4_096);
		const other = await loaded(path);
		const lowered = limits.sized(route());
		await limits.forget(lowered);
		expect(limits.sized(lowered).contextWindow).toBe(600_000);

		await other.learn(route({ provider: "second" }), 100_000);
		const next = await loaded(path);
		expect(next.sized(route()).contextWindow).toBe(600_000);
		expect(next.sized(route({ provider: "second" })).contextWindow).toBe(100_000);
	});

	it("survive a damaged file, and last for the process when the file cannot be written", async () => {
		const path = limitsPath();
		writeFileSync(path, "{ not json");
		expect((await loaded(path)).sized(route()).contextWindow).toBe(600_000);

		const unwritable = await loaded(join(path, "below-a-file.json"));
		await unwritable.learn(route(), 272_000);
		await unwritable.learn(route({ provider: "second" }), 100_000);
		expect(unwritable.sized(route()).contextWindow).toBe(272_000);
	});
});
