import { describe, expect, test } from "vitest";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { AGENT_MODES, animationFor, colorFor, NeuralPulse, renderWorkingModeFrame } from "./agent-modes.ts";

describe("agent mode visual identity", () => {
	for (const { id } of AGENT_MODES) {
		test(`${id} changes shape without changing the status text column`, () => {
			const frames = Array.from({ length: 120 }, (_, index) => renderWorkingModeFrame(id, index * 20));
			const shapes = frames.map(stripTerminalSequences);
			expect(new Set(shapes).size).toBeGreaterThan(1);
			expect(new Set(shapes.map(visibleWidth)).size).toBe(1);
			for (const frame of frames) {
				expect(frame.replace(/\x1b\[(?:38;5;\d+|39)m/g, "")).not.toContain("\x1b");
				expect(frame).not.toContain("\x1b[38;2;");
				expect(frame).toContain("\x1b[38;5;");
			}
		});
	}

	test("#given the four modes #then each has its own colour and animation", () => {
		// when
		const colours = AGENT_MODES.map((mode) => colorFor(mode.id));
		const frames = AGENT_MODES.map((mode) => animationFor(mode.id).frames.length);

		// then
		expect(new Set(colours).size).toBe(4);
		expect(frames.every((count) => count > 1)).toBe(true);
	});

	test("uses only indexed foreground colors for every pulse frame on 256-color terminals", () => {
		const pulse = new NeuralPulse({ colour: "#B48FF5" });
		for (let time = 0; time < 1200; time += 100) {
			const indexed = pulse.render(time, "256color");
			const rgb = pulse.render(time, "truecolor");
			const glyphs = stripTerminalSequences(indexed);
			expect(indexed).toMatch(/^(?:\x1b\[38;5;\d+m[⠶⣿]){8}\x1b\[39m$/);
			expect(rgb).toContain("\x1b[38;2;");
			expect(glyphs).toBe(stripTerminalSequences(rgb));
		}
	});

	test("#given hephaestus #when the animation advances #then the equaliser breathes", () => {
		// given
		const animation = animationFor("hephaestus");

		// when
		const first = animation.frame(0);
		const later = animation.frame(2);

		// then
		expect(first).not.toBe(later);
		expect(visibleWidth(first)).toBe(visibleWidth(later));
	});

	test("#given a mode without an animation #then it falls back instead of throwing", () => {
		expect(animationFor("nope" as never).frame(0).length).toBeGreaterThan(0);
	});
});
