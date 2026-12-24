import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InteractiveMode } from "../../../src/modes/interactive/interactive-mode.ts";

type QuitContext = {
	clearEditor: () => void;
	shutdown: () => Promise<void>;
};

const handleCtrlC = Reflect.get(InteractiveMode.prototype, "handleCtrlC") as (this: QuitContext) => void;

function createQuitContext() {
	return { lastSigintTime: 0, clearEditor: vi.fn(), shutdown: vi.fn(async () => {}) };
}

describe("InteractiveMode Ctrl+C twice", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("clears the editor on the first press and quits on the second", () => {
		const context = createQuitContext();

		handleCtrlC.call(context);
		expect(context.clearEditor).toHaveBeenCalledTimes(1);
		expect(context.shutdown).not.toHaveBeenCalled();

		vi.advanceTimersByTime(300);
		handleCtrlC.call(context);
		expect(context.clearEditor).toHaveBeenCalledTimes(1);
		expect(context.shutdown).toHaveBeenCalledTimes(1);
	});

	it("quits when the event loop was blocked between the presses", () => {
		const context = createQuitContext();
		handleCtrlC.call(context);

		// Two seconds pass and no timer runs. The overdue timer then runs before the waiting press is read.
		vi.setSystemTime(Date.now() + 2_000);
		vi.advanceTimersToNextTimer();
		handleCtrlC.call(context);

		expect(context.shutdown).toHaveBeenCalledTimes(1);
	});

	it("clears the editor again when the second press comes late", () => {
		const context = createQuitContext();
		handleCtrlC.call(context);

		vi.advanceTimersByTime(1_000);
		handleCtrlC.call(context);

		expect(context.clearEditor).toHaveBeenCalledTimes(2);
		expect(context.shutdown).not.toHaveBeenCalled();
	});
});
