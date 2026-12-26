import { TICKER_GRID_MS, tickerClock } from "@code-yeongyu/senpi";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderEvalResult } from "../src/tool/render.ts";
import type { EvalToolDetails } from "../src/tool/types.ts";
import { evalResult, renderLines, resultContext } from "./eval-render-fixtures.ts";

const T0 = 1_000_000;
const SPINNER_GLYPHS = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";
const SPINNER_GLYPH = new RegExp(`[${SPINNER_GLYPHS}]`, "u");

function detailsWithStatus(status: "running" | "detached" | "complete"): EvalToolDetails {
	return {
		language: "js",
		languages: ["js"],
		summary: "ticker contract",
		durationMs: 1_000,
		toolCalls: [],
		truncated: false,
		cells: [
			{
				index: 0,
				summary: "ticker",
				code: "1",
				language: "js",
				output: "",
				status,
				startedAt: T0,
				durationMs: 1_000,
			},
		],
	};
}

describe("eval result live ticker", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	// Regression: senpi#2503. Quiet cells receive no host spinner frames.
	it("animates a quiet running cell between elapsed-second updates without a host spinner", () => {
		vi.useFakeTimers();
		vi.setSystemTime(T0);
		const frames: string[] = [];
		const component = renderEvalResult(
			evalResult(detailsWithStatus("running"), "running"),
			{ expanded: false, isPartial: true },
			undefined,
			resultContext({ invalidate: () => frames.push(renderLines(component)[0] ?? "") }),
		);
		const initial = renderLines(component)[0];

		vi.advanceTimersByTime(100);
		renderEvalResult(
			evalResult(detailsWithStatus("complete"), "done"),
			{ expanded: false, isPartial: false },
			undefined,
			resultContext({ now: T0, lastComponent: component }),
		);

		expect(frames).toHaveLength(1);
		expect(frames[0]).not.toBe(initial);
		expect(frames[0]).toContain("running");
		expect(frames[0]).toContain("<1s");
	});

	it("paints every spinner glyph of a running cell once, on a shared clock grid that its frames do not line up with", () => {
		vi.useFakeTimers();
		vi.setSystemTime(T0);
		const shimmer = tickerClock.every(TICKER_GRID_MS, () => {});
		vi.advanceTimersByTime(20);
		const running = detailsWithStatus("running");
		// The cell started 90 ms before its row renders, so its 100 ms spinner frames fall 10 ms after each render tick.
		const startedEarlier = {
			...running,
			cells: running.cells?.map((cell) => ({ ...cell, startedAt: Date.now() - 90 })),
		};
		const glyphs: string[] = [];
		const component = renderEvalResult(
			evalResult(startedEarlier, "running"),
			{ expanded: false, isPartial: true },
			undefined,
			resultContext({
				invalidate: () => glyphs.push(SPINNER_GLYPH.exec(renderLines(component)[0] ?? "")?.[0] ?? ""),
			}),
		);
		vi.advanceTimersByTime(2_000);
		renderEvalResult(
			evalResult(detailsWithStatus("complete"), "done"),
			{ expanded: false, isPartial: false },
			undefined,
			resultContext({ now: T0, lastComponent: component }),
		);
		shimmer.stop();

		expect(glyphs).toHaveLength(20);
		for (const [index, glyph] of glyphs.entries()) expect(glyph).toBe(SPINNER_GLYPHS[(index + 1) % 10]);
	});

	it("does not arm the repaint ticker for a detached cell card", () => {
		vi.useFakeTimers();
		renderEvalResult(
			evalResult(detailsWithStatus("detached"), "detached"),
			{ expanded: false, isPartial: false },
			undefined,
			resultContext({ now: T0 }),
		);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("does not arm the repaint ticker for a terminal cell card", () => {
		vi.useFakeTimers();
		renderEvalResult(
			evalResult(detailsWithStatus("complete"), "done"),
			{ expanded: false, isPartial: false },
			undefined,
			resultContext({ now: T0 }),
		);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("arms the ticker for a running cell and stops it on the terminal re-render", () => {
		vi.useFakeTimers();
		const component = renderEvalResult(
			evalResult(detailsWithStatus("running"), "running"),
			{ expanded: false, isPartial: false },
			undefined,
			resultContext({ now: T0 }),
		);
		expect(vi.getTimerCount()).toBe(1);
		renderEvalResult(
			evalResult(detailsWithStatus("complete"), "done"),
			{ expanded: false, isPartial: false },
			undefined,
			resultContext({ now: T0, lastComponent: component }),
		);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("stops the ticker when the row stops rendering, and rearms on the next render", () => {
		vi.useFakeTimers();
		const component = renderEvalResult(
			evalResult(detailsWithStatus("running"), "running"),
			{ expanded: false, isPartial: false },
			undefined,
			resultContext({ now: T0 }),
		);
		expect(vi.getTimerCount()).toBe(1);
		vi.advanceTimersByTime(61_000);
		expect(vi.getTimerCount()).toBe(0);
		renderLines(component);
		expect(vi.getTimerCount()).toBe(1);
	});
});
