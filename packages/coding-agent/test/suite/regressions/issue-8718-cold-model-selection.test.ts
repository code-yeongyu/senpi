import { expect, it, vi } from "vitest";
import { runSetModel } from "../../../src/modes/rpc/handlers-model.ts";
import { createHarness } from "../harness.ts";

it("a cold tracked pick waits for availability and never falls back to a blocking registry read", async () => {
	const h = await createHarness({
		persistSession: true,
		models: ["initial", "next"].map((id) => ({ id, contextWindow: 500_000, maxTokens: 8000 })),
	});
	try {
		const { session } = h;
		const runtime = session.modelRuntime;
		const registry = vi.spyOn(session.modelRegistry, "getAvailable");
		// A busy refresh can finish without publishing a snapshot.
		vi.spyOn(runtime, "hasAvailabilitySnapshot").mockReturnValue(false);
		const refresh = vi.spyOn(runtime, "getAvailable").mockResolvedValue([]);
		const select = () =>
			runSetModel(
				{ session, by: { connectionId: "synthetic" } },
				{
					type: "set_model",
					scope: "session",
					expectedDurableSessionId: session.sessionId,
					provider: h.models[0].provider,
					modelId: "next",
					effectId: "cold-selection",
					settingsRevision: "opaque",
				},
			);
		expect(await select()).toMatchObject({ data: { state: "failed", effect: { outcome: { kind: "error" } } } });
		expect(await select()).toMatchObject({ data: { state: "failed", replayed: true } });
		expect(refresh).toHaveBeenCalledTimes(1);
		expect(registry).not.toHaveBeenCalled();
		expect(session.model?.id).toBe("initial");
	} finally {
		vi.restoreAllMocks();
		h.cleanup();
	}
});
