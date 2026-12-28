// The tool result reveal controller's timer: no timer for an already revealed result, one running timer through a
// partial update, no timer left after finish, and the paced step for the unrevealed backlog.
import { afterEach, describe, expect, test, vi } from "vitest";
import type { ToolExecutionResult } from "../src/modes/interactive/components/tool-execution-types.ts";
import { DEFAULT_SMOOTH_FPS, nextStep } from "../src/modes/interactive/streaming-reveal.ts";
import { ToolResultRevealController } from "../src/modes/interactive/tool-result-reveal.ts";

class RecordingComponent {
	readonly results: Array<{ result: ToolExecutionResult; isPartial: boolean }> = [];

	updateResult(result: ToolExecutionResult, isPartial = false): void {
		this.results.push({ result, isPartial });
	}
}

function textResult(text: string): ToolExecutionResult {
	return { content: [{ type: "text", text }], details: undefined, isError: false };
}

function latestText(component: RecordingComponent): string {
	const latest = component.results.at(-1)?.result.content[0];
	if (latest?.type !== "text") throw new Error("Expected a text result");
	return latest.text;
}

function makeController(): { controller: ToolResultRevealController; requestRender: ReturnType<typeof vi.fn> } {
	const requestRender = vi.fn();
	return {
		controller: new ToolResultRevealController({
			getSmoothStreaming: () => true,
			getSmoothStreamingFps: () => DEFAULT_SMOOTH_FPS,
			requestRender,
		}),
		requestRender,
	};
}

afterEach(() => {
	vi.restoreAllMocks();
	vi.useRealTimers();
});

describe("the tool result reveal controller's timer", () => {
	test("keeps no timer for a result that is already fully revealed", () => {
		vi.useFakeTimers();
		const { controller } = makeController();
		const component = new RecordingComponent();

		controller.update("call-1", component, textResult("done"));

		expect(vi.getTimerCount()).toBe(0);
		controller.stop();
	});

	test("keeps the one running timer through a partial update", () => {
		vi.useFakeTimers();
		const now = 0;
		vi.spyOn(performance, "now").mockImplementation(() => now);
		const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
		const { controller } = makeController();
		const component = new RecordingComponent();

		controller.update("call-1", component, textResult(""));
		controller.update("call-1", component, textResult("first line\n"));
		controller.update("call-1", component, textResult("first line\nsecond line\n"));

		expect(setTimeoutSpy).toHaveBeenCalledTimes(1);
		controller.stop();
	});

	test("clears the running timer when stop is called", () => {
		vi.useFakeTimers();
		const { controller } = makeController();
		const component = new RecordingComponent();
		controller.update("call-1", component, textResult(""));
		controller.update("call-1", component, textResult("output still to reveal"));
		expect(vi.getTimerCount()).toBe(1);

		controller.stop();

		expect(vi.getTimerCount()).toBe(0);
	});

	test("clears the timer when the revealed result finishes", () => {
		vi.useFakeTimers();
		const { controller } = makeController();
		const component = new RecordingComponent();
		controller.update("call-1", component, textResult(""));
		controller.update("call-1", component, textResult("output still to reveal"));

		controller.finish("call-1");

		expect(latestText(component)).toBe("output still to reveal");
		expect(vi.getTimerCount()).toBe(0);
		controller.stop();
	});

	test("advances by the paced step for the unrevealed backlog", () => {
		vi.useFakeTimers();
		let now = 0;
		vi.spyOn(performance, "now").mockImplementation(() => now);
		const { controller } = makeController();
		const component = new RecordingComponent();
		controller.update("call-1", component, textResult("a".repeat(20)));
		controller.update("call-1", component, textResult("a".repeat(60)));

		now = 100;
		vi.advanceTimersByTime(17);

		const expected = 20 + Math.floor(nextStep(60 - 20, 100));
		expect(latestText(component).length).toBe(expected);
		controller.stop();
	});
});
