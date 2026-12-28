// The reveal window boundary: a skin-tone modifier that begins at the window end still joins its cluster, and a
// controller with only a target (no bound component) is not the pacing writer.
import { afterEach, describe, expect, test, vi } from "vitest";
import { BlockUnitCounter } from "../src/modes/interactive/streaming-reveal-content.ts";
import { StreamingRevealController } from "../src/modes/interactive/streaming-reveal.ts";
import { makeMessage } from "./helpers/streaming-reveal.ts";

afterEach(() => {
	vi.restoreAllMocks();
	vi.useRealTimers();
});

describe("the grapheme read window boundary", () => {
	test("keeps an astral modifier starting at the window end in the cluster before it", () => {
		const text = `e\u0301\u0323\u{1F3FF}b`;
		const counter = new BlockUnitCounter();

		expect(counter.slice(0, text, 1)).toBe("e\u0301\u0323\u{1F3FF}");
		expect(counter.count(0, text)).toBe(2);
	});
});

describe("a streaming reveal controller without a bound component", () => {
	test("does not claim to pace a head it only holds as a target", () => {
		const controller = new StreamingRevealController({
			getSmoothStreaming: () => true,
			getSmoothStreamingFps: () => 60,
			getHideThinkingBlock: () => false,
			requestRender: () => {},
		});
		const head = makeMessage([{ type: "text", text: "answer" }]);

		controller.setTarget(head);

		expect(controller.isPacingHead(head)).toBe(false);
	});
});
