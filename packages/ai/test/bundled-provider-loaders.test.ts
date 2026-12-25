import { beforeEach, describe, expect, it, vi } from "vitest";
import { createFauxCore } from "../src/providers/faux.ts";
import type { ProviderStreams } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

/** What the strictest of the three setters takes: a module, or a function that loads it. */
type Bundled = Parameters<typeof import("../src/api/cursor-agent.lazy.ts").setCursorAgentProviderModule>[0];

const PROVIDERS: ReadonlyArray<{ name: string; register: (bundled: Bundled) => Promise<ProviderStreams> }> = [
	{
		name: "Bedrock",
		register: async (bundled) => {
			const lazy = await import("../src/api/bedrock-converse-stream.lazy.ts");
			lazy.setBedrockProviderModule(bundled);
			return lazy.bedrockConverseStreamApi();
		},
	},
	{
		name: "Cursor",
		register: async (bundled) => {
			const lazy = await import("../src/api/cursor-agent.lazy.ts");
			lazy.setCursorAgentProviderModule(bundled);
			return lazy.cursorAgentApi();
		},
	},
	{
		name: "Devin",
		register: async (bundled) => {
			const lazy = await import("../src/api/devin-agent.lazy.ts");
			lazy.setDevinAgentProviderModule(bundled);
			return lazy.devinAgentApi();
		},
	},
];

beforeEach(() => vi.resetModules());

describe.each(PROVIDERS)("the bundled $name provider", ({ register }) => {
	it("runs a registered loader with the first request and not before", async () => {
		const core = createFauxCore({});
		const load = vi.fn(async () => ({ ...core, fetchCursorUsableModels: async () => null }));

		const api = await register(load);
		expect(load).not.toHaveBeenCalled();

		await api.streamSimple(core.getModel(), normalizeContext({ messages: [] })).result();
		expect(load).toHaveBeenCalledOnce();
		expect(core.getCallLog()).toHaveLength(1);
	});

	it("takes the module itself", async () => {
		const core = createFauxCore({});

		const api = await register({ ...core, fetchCursorUsableModels: async () => null });
		await api.streamSimple(core.getModel(), normalizeContext({ messages: [] })).result();

		expect(core.getCallLog()).toHaveLength(1);
	});
});
