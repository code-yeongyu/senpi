import assert from "node:assert";
import { describe, it } from "node:test";
import type { Component } from "../src/index.ts";
import { frameLineBytesTotals, TUI } from "../src/index.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

// senpi#1960 todo 2: the frame-level figure - the byte cost of the lines the last frame holds -
// reported alongside the render cache so the memory report can attribute a long session's growth.

class LinesComponent implements Component {
	#output: readonly string[];
	constructor(output: readonly string[]) {
		this.#output = output;
	}
	set(output: readonly string[]): void {
		this.#output = output;
	}
	render(_width: number): string[] {
		return [...this.#output];
	}
	invalidate(): void {}
}

describe("frame line byte totals (#1960)", () => {
	it("is zero before any frame renders", () => {
		assert.equal(frameLineBytesTotals().previousLinesBytes, 0);
	});

	it("reports the committed frame's line bytes after a render and releases them on stop", async () => {
		const terminal = new VirtualTerminal(40, 4);
		const tui = new TUI(terminal);
		const frame = ["alpha line", "beta"];
		tui.addChild(new LinesComponent(frame));
		const before = frameLineBytesTotals().previousLinesBytes;
		tui.start();

		// The signal is the render itself: subscribe to it before triggering, then await it bounded.
		const settled = terminal.waitForRender();
		tui.requestRender();
		await settled;

		// What the TUI commits per frame (tui.ts setPreviousLines): each text line normalized with the
		// segment-reset suffix, then the estimator - an 8-byte slot per line plus 2 per code unit.
		const SEGMENT_RESET_SUFFIX = "\x1b[0m\x1b]8;;\x07";
		const committed = frame.map((line) => line + SEGMENT_RESET_SUFFIX);
		const committedBytes = committed.length * 8 + committed.join("").length * 2;
		const rendered = frameLineBytesTotals().previousLinesBytes;
		assert.equal(
			rendered,
			before + committedBytes,
			`committed frame cost: ${before} + ${committedBytes} (got ${rendered})`,
		);

		tui.stop();
		assert.equal(
			frameLineBytesTotals().previousLinesBytes,
			before,
			"stopping the TUI releases its frame from the process total",
		);
	});

	it("keeps the exact global total through CJK tail replacements, growth, shrink, and stop", async () => {
		const SEGMENT_RESET_SUFFIX = "\x1b[0m\x1b]8;;\x07";
		const committedBytes = (frame: readonly string[]): number => {
			const committed = frame.map((line) => line + SEGMENT_RESET_SUFFIX);
			return committed.length * 8 + committed.join("").length * 2;
		};
		const terminal = new VirtualTerminal(40, 6);
		const tui = new TUI(terminal);
		const component = new LinesComponent(["한글 첫 줄", "漢字 둘째 줄"]);
		tui.addChild(component);
		const before = frameLineBytesTotals().previousLinesBytes;

		const initial = terminal.waitForRender();
		tui.start();
		await initial;
		assert.equal(
			frameLineBytesTotals().previousLinesBytes,
			before + committedBytes(["한글 첫 줄", "漢字 둘째 줄"]),
			"initial CJK frame",
		);

		const frames: string[][] = [
			["한글 첫 줄", "漢字 둘째 줄", "꼬리 가"],
			["한글 첫 줄", "漢字 둘째 줄", "꼬리 나다라 漢"],
			["한글 첫 줄", "漢字 둘째 줄", "꼬리 나다라 漢", "새 줄 🙂"],
			["한글 첫 줄"],
		];
		for (const frame of frames) {
			component.set(frame);
			const settled = terminal.waitForRender();
			tui.requestRender();
			await settled;
			assert.equal(
				frameLineBytesTotals().previousLinesBytes,
				before + committedBytes(frame),
				`CJK frame ${JSON.stringify(frame)}`,
			);
		}

		tui.stop();
		assert.equal(
			frameLineBytesTotals().previousLinesBytes,
			before,
			"stopping after CJK frames releases the frame from the process total",
		);
	});
});
