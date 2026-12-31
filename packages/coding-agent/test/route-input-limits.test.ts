import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeTempDir } from "../../../scripts/vitest-temp.ts";
import { ROUTE_INPUT_LIMIT_TTL_MS, RouteInputLimits } from "../src/core/route-input-limits.ts";

const route = (over: Partial<Model<Api>> = {}): Model<Api> =>
	({
		id: "gpt-6.3-astra",
		provider: "router",
		baseUrl: "http://router.test/v1",
		contextWindow: 600_000,
		...over,
	}) as Model<Api>;

describe("the input limits of routes", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("lower the window of the route that refused, and of no other", () => {
		const limits = new RouteInputLimits(undefined);
		const refused = route();
		expect(limits.learn(refused, 272_000)).toBe(true);
		expect(refused.contextWindow).toBe(272_000);

		const same = route();
		const others = [
			route({ provider: "openai" }),
			route({ baseUrl: "http://other.test/v1" }),
			route({ id: "gpt-6-sol" }),
		];
		for (const model of [same, ...others]) limits.apply(model);
		expect(same.contextWindow).toBe(272_000);
		expect(others.map((model) => model.contextWindow)).toEqual([600_000, 600_000, 600_000]);
	});

	it("never raise a window", () => {
		const limits = new RouteInputLimits(undefined);
		const model = route({ contextWindow: 256_000 });
		expect(limits.learn(model, 272_000)).toBe(false);
		expect(model.contextWindow).toBe(256_000);
	});

	it("outlast a restart and lapse after a day, in a running process too", () => {
		vi.useFakeTimers({ toFake: ["Date"], now: 1_000_000 });
		const path = join(makeTempDir("route-limits-"), "route-input-limits.json");
		const first = route();
		const limits = new RouteInputLimits(path);
		limits.learn(first, 272_000);

		const restarted = route();
		new RouteInputLimits(path).apply(restarted);
		expect(restarted.contextWindow).toBe(272_000);

		vi.setSystemTime(1_000_000 + ROUTE_INPUT_LIMIT_TTL_MS);
		limits.apply(first);
		expect(first.contextWindow).toBe(600_000);
		const later = route();
		new RouteInputLimits(path).apply(later);
		expect(later.contextWindow).toBe(600_000);
	});

	it("keep what another process learned, and survive a damaged file", () => {
		const path = join(makeTempDir("route-limits-"), "route-input-limits.json");
		const [one, two] = [new RouteInputLimits(path), new RouteInputLimits(path)];
		two.apply(route());
		one.learn(route(), 272_000);
		two.learn(route({ provider: "second" }), 100_000);
		expect(Object.keys(JSON.parse(readFileSync(path, "utf8")))).toHaveLength(2);

		writeFileSync(path, "{ not json");
		const model = route();
		new RouteInputLimits(path).apply(model);
		expect(model.contextWindow).toBe(600_000);
	});
});
