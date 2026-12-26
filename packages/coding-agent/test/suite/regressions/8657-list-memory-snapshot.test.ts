import { expect, it } from "vitest";
import { SessionCommandRouter } from "../../../src/modes/rpc/session-command-router.ts";
import { SessionEventWriter } from "../../../src/modes/rpc/session-event-writer.ts";
import { evictionRegistry, idleEntry } from "../rpc-host-observer-support.ts";

// #8657: every row in a single list must describe the same instant, even while heap readings change.
it("samples the host and its kernels once per list and attributes each kernel to its session", async () => {
	const first = evictionRegistry(idleEntry(0), "first");
	const second = evictionRegistry(idleEntry(0), "second");
	const router = new SessionCommandRouter(
		{ ...first, list: () => [...first.list(), ...second.list()], size: 2 },
		new SessionEventWriter(() => {}),
		{ cwd: process.cwd() },
		undefined,
		{},
		{ idleEvictionMs: Number.POSITIVE_INFINITY },
	);
	let heaps = 0;
	let inventories = 0;
	router.setHostMemoryView({
		mainHeapBytes: () => ++heaps * 1000,
		kernels: () => [
			{ sessionId: "first", language: "js", liveBytes: ++inventories * 10, measure: "heap" },
			{ sessionId: "first", language: "py", liveBytes: 12, measure: "heap" },
			{ sessionId: "second", language: "js", liveBytes: 7, measure: "heap" },
		],
	});
	try {
		for (const sample of [1, 2]) {
			const reply = await router.handle({ id: `list-${sample}`, type: "list_sessions" });
			expect(reply).toMatchObject({
				success: true,
				data: {
					sessions: [
						{
							sessionId: "first",
							memory: { main_heap_bytes: 1000 * sample, kernel_heap_bytes: 10 * sample + 12, kernel_count: 2 },
						},
						{
							sessionId: "second",
							memory: { main_heap_bytes: 1000 * sample, kernel_heap_bytes: 7, kernel_count: 1 },
						},
					],
				},
			});
			expect({ heaps, inventories }).toEqual({ heaps: sample, inventories: sample });
		}
	} finally {
		await router.dispose();
	}
});
