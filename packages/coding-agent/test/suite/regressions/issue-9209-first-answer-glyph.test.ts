import { tmpdir } from "node:os";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	countOccurrences,
	FRAME_BEGIN,
	FRAME_END,
	LoggingVirtualTerminal,
	SCREEN_CLEAR,
} from "../../../../tui/test/mux-scrollback-harness.ts";
import { AssistantMessageComponent } from "../../../src/modes/interactive/components/assistant-message.ts";
import { StreamingRevealController } from "../../../src/modes/interactive/streaming-reveal.ts";
import { initTheme } from "../../../src/modes/interactive/theme/theme.ts";
import { createInteractiveTui } from "../../../src/modes/interactive/tui-renderer.ts";
import { latestMessage, makeController, makeMessage, textAt, thinkingAt } from "../../helpers/streaming-reveal.ts";

// #9209: the arrival frame can already show the first answer glyph while the pacing clock fills its reserve.
beforeEach(() => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
});
afterEach(() => {
	vi.useRealTimers();
});

it.each(["regular", "fullscreen"] as const)(
	"shows one glyph on the %s delta frame and paces the rest across a burst gap",
	async (tuiMode) => {
		initTheme("dark");
		const terminal = new LoggingVirtualTerminal(48, 8);
		const ui = createInteractiveTui({ tuiMode, terminal, showHardwareCursor: false, logDirectory: tmpdir() });
		const component = new AssistantMessageComponent(undefined, true);
		const controller = new StreamingRevealController({
			getSmoothStreaming: () => true,
			getSmoothStreamingFps: () => 50,
			getHideThinkingBlock: () => true,
			requestRender: () => ui.requestRender(),
		});
		const thought = { type: "thinking", thinking: "private thought" } as const;
		const burst = "한abcdefghijk";
		const next = `${burst} second burst`;
		const frame = async () => {
			ui.renderNow();
			const viewport = terminal.flushAndGetViewport();
			// The emulator parses what was written in a timer of its own, due now.
			vi.advanceTimersByTime(0);
			return (await viewport).map((row) => row.trim());
		};
		ui.addChild(component);
		controller.begin(component, makeMessage([thought]));
		ui.start();
		try {
			await frame();
			terminal.clearWrites();
			controller.setTarget(makeMessage([thought, { type: "text", text: burst }]));
			ui.requestRender();
			expect(await frame()).toContain("한");
			const wire = terminal.getWrites();
			expect(countOccurrences(wire, FRAME_BEGIN)).toBe(1);
			expect(countOccurrences(wire, FRAME_END)).toBe(1);
			expect(wire.split(FRAME_BEGIN)[1]?.split(FRAME_END)[0]).toContain("한");
			expect(wire).not.toContain(SCREEN_CLEAR);
			expect(wire).not.toContain("private thought");
			vi.advanceTimersByTime(79);
			expect(await frame()).toContain("한");
			vi.advanceTimersByTime(71);
			expect(await frame()).toContain("한abcde");
			controller.setTarget(makeMessage([thought, { type: "text", text: next }]));
			ui.requestRender();
			expect(await frame()).toContain("한abcde");
			vi.advanceTimersByTime(20);
			expect(await frame()).toContain("한abcdefg");
			controller.setTarget(
				makeMessage([
					thought,
					{ type: "text", text: next },
					{ type: "toolCall", id: "call", name: "read", arguments: {} },
				]),
			);
			ui.requestRender();
			expect(await frame()).toContain(next);
			controller.begin(component, makeMessage([{ type: "text", text: "새 answer" }]));
			ui.requestRender();
			expect(await frame()).toContain("새");
			controller.stop();
			component.updateContent(makeMessage([{ type: "text", text: "새 answer complete" }]));
			ui.requestRender();
			expect(await frame()).toContain("새 answer complete");
			vi.advanceTimersByTime(1000);
			expect(await frame()).toContain("새 answer complete");
		} finally {
			controller.stop();
			ui.stop();
		}
	},
);

it.each(["👨‍👩‍👧‍👦", "e\u0301", "한"])("keeps %s intact across mutable updates and the first paced tick", (glyph) => {
	const { controller, component, requestRender } = makeController({ fps: () => 50 });
	const block = { type: "text" as const, text: "" };
	const head = makeMessage([{ type: "text", text: "\r\n" }, block]);
	controller.begin(component, head);
	block.text = `  ${glyph}rest`;
	controller.setTarget({ ...head });
	expect(textAt(latestMessage(component), 1)).toBe(`  ${glyph}`);
	block.text += " more";
	controller.setTarget({ ...head });
	expect(requestRender).not.toHaveBeenCalled();
	vi.advanceTimersByTime(80);
	expect(textAt(latestMessage(component), 1)).toBe(`  ${glyph}`);
	controller.stop();
});

it("does not reveal an answer ahead of visible thinking", () => {
	const { controller, component } = makeController();
	controller.begin(
		component,
		makeMessage([
			{ type: "thinking", thinking: "reasoning" },
			{ type: "text", text: "answer" },
		]),
	);
	expect(thinkingAt(latestMessage(component))).toBe("");
	expect(textAt(latestMessage(component), 1)).toBe("");
	controller.stop();
});

it("waits for a split surrogate pair before showing the first glyph", () => {
	const { controller, component } = makeController();
	controller.begin(component, makeMessage([{ type: "text", text: "\ud83d" }]));
	expect(textAt(latestMessage(component))).toBe("");
	controller.setTarget(makeMessage([{ type: "text", text: "😺paw" }]));
	expect(textAt(latestMessage(component))).toBe("😺");
	controller.stop();
});
