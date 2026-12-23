import { afterEach, describe, expect, it } from "vitest";
import { InteractiveMode } from "../../../src/modes/interactive/interactive-mode.ts";
import { createHarness, type Harness } from "../harness.ts";

type OrderedMessage = {
	readonly text: string;
	readonly mode: "steer" | "followUp";
	readonly enqueueOrder: number;
};

type ClearedQueues = {
	steering: string[];
	followUp: string[];
	ordered: OrderedMessage[];
};

function clearAllQueues(context: object, options?: { abortWillFollow: boolean }): ClearedQueues {
	const clear = Reflect.get(InteractiveMode.prototype, "clearAllQueues");
	if (typeof clear !== "function") throw new Error("Expected InteractiveMode.clearAllQueues");
	return clear.call(context, options) as ClearedQueues;
}

function orderedShape(messages: readonly OrderedMessage[]): Array<{ text: string; mode: string }> {
	return messages.map(({ text, mode }) => ({ text, mode }));
}

describe("terminal compaction queue recovery order", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	it("exposes global chronology non-enumerably without changing legacy buckets", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		await harness.session.followUp("older follow-up");
		const image = { type: "image" as const, data: "aW1hZ2U=", mimeType: "image/png" };
		await harness.session.steer("newer steering", [image]);

		const cleared = harness.session.clearQueue();

		expect(cleared).toEqual({ steering: ["newer steering"], followUp: ["older follow-up"] });
		expect(Object.keys(cleared)).toEqual(["steering", "followUp"]);
		// `clear_queue` answers with `ordered`: image data stays out of it.
		expect(JSON.stringify(cleared.ordered)).not.toContain(image.data);
		expect(cleared.images.get(cleared.ordered[1]?.queuedId ?? "")).toEqual([image]);
		expect(orderedShape(cleared.ordered)).toEqual([
			{ text: "older follow-up", mode: "followUp" },
			{ text: "newer steering", mode: "steer" },
		]);
	});

	it("returns the messages in the order sent and does not mark a non-aborting restore", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		await harness.session.steer("native first");
		await harness.session.followUp("native second");

		const cleared = clearAllQueues({ session: harness.session }, { abortWillFollow: false });
		const abortEvents: string[] = [];
		const unsubscribe = harness.session.subscribe((event) => {
			if (event.type === "session_abort") abortEvents.push(event.type);
		});
		await harness.session.abort();
		unsubscribe();

		expect(cleared.ordered.map((message) => message.text)).toEqual(["native first", "native second"]);
		expect(abortEvents).toEqual([]);
	});
});
