import assert from "node:assert";
import { describe, it } from "node:test";
import { TUI } from "../src/tui.ts";
import { TuiAltScreen } from "../src/tui-alt-screen.ts";
import type { ScreenPosition } from "../src/resize-placement.ts";
import {
	assertFrameBalanced,
	countOccurrences,
	FRAME_BEGIN,
	LoggingVirtualTerminal,
	muxOptions,
	nonMuxOptions,
	ROW_CLEAR,
	SCREEN_CLEAR,
	SCROLLBACK_CLEAR,
	StaticComponent,
	withEnv,
} from "./mux-scrollback-harness.ts";

const TRANSCRIPT = Array.from({ length: 40 }, (_, index) => "transcript row " + index);

function textTui(terminal: LoggingVirtualTerminal, options: ReturnType<typeof muxOptions> = muxOptions()): TUI {
	const tui = new TUI(terminal, options);
	const component = new StaticComponent();
	component.lines = TRANSCRIPT;
	tui.addChild(component);
	return tui;
}

async function withPlatform<T>(platform: NodeJS.Platform, run: () => Promise<T>): Promise<T> {
	const descriptor = Object.getOwnPropertyDescriptor(process, "platform");
	assert.ok(descriptor);
	Object.defineProperty(process, "platform", { configurable: true, value: platform });
	try {
		return await run();
	} finally {
		Object.defineProperty(process, "platform", descriptor);
	}
}

class HeldPaneTerminal extends LoggingVirtualTerminal {
	queries = 0;
	readonly queryStarted = Promise.withResolvers<void>();
	answer: (position: ScreenPosition | undefined) => void = () => {};

	queryResizedCursor(): Promise<ScreenPosition | undefined> {
		this.queries++;
		this.queryStarted.resolve();
		return new Promise((resolve) => {
			this.answer = resolve;
		});
	}
}

describe("TUI theme repaint path (senpi#9960)", () => {
	it("repaints only the visible viewport and keeps resize placement pending in a multiplexer", async () => {
		const terminal = new LoggingVirtualTerminal(40, 6);
		const tui = textTui(terminal, muxOptions());
		tui.start();
		await terminal.waitForRender();
		terminal.clearWrites();
		const fullRedraws = tui.fullRedraws;
		const viewportRepaints = tui.muxViewportRepaints;

		tui.requestThemeRepaint();
		await terminal.waitForRender();

		const writes = terminal.getWrites();
		assert.strictEqual(countOccurrences(writes, ROW_CLEAR), terminal.rows, "every visible row is repainted once");
		assert.strictEqual(countOccurrences(writes, SCREEN_CLEAR), 0, "no screen clear");
		assert.strictEqual(countOccurrences(writes, SCROLLBACK_CLEAR), 0, "no scrollback clear");
		assert.equal(writes.includes("transcript row 0"), false, "offscreen rows are not re-emitted");
		assert.strictEqual(tui.fullRedraws, fullRedraws, "full redraw count stays flat");
		assert.strictEqual(tui.muxViewportRepaints, viewportRepaints + 1, "viewport repaint counted");
		assert.strictEqual(terminal.getViewport().at(-1), TRANSCRIPT.at(-1));
		assertFrameBalanced(writes);
		tui.stop();
	});

	it("keeps the pending resize placement while a theme repaint waits on it in a multiplexer", async () => {
		const terminal = new HeldPaneTerminal(40, 6);
		const tui = textTui(terminal, muxOptions());
		tui.start();
		await terminal.waitForRender();
		terminal.clearWrites();
		const fullRedraws = tui.fullRedraws;

		terminal.resize(30, 6);
		tui.requestThemeRepaint();
		await terminal.queryStarted.promise;

		assert.strictEqual(terminal.queries, 1);
		assert.strictEqual(terminal.getWrites(), "", "nothing paints while resize placement is pending");
		assert.strictEqual(tui.fullRedraws, fullRedraws);

		terminal.answer({ row: 1, column: 1 });
		await terminal.waitForRender();
		const writes = terminal.getWrites();
		assert.strictEqual(countOccurrences(writes, SCREEN_CLEAR), 0, "resize placement repaints without ESC[2J");
		assert.strictEqual(countOccurrences(writes, SCROLLBACK_CLEAR), 0, "resize placement never clears scrollback");
		assertFrameBalanced(writes);
		assert.ok(writes.length > 0, "the pending resize produced a frame");
		tui.stop();
	});

	it("repaints the visible viewport for a theme repaint on bare win32", async () => {
		await withPlatform("win32", async () => {
			const terminal = new LoggingVirtualTerminal(40, 6);
			const tui = textTui(terminal, nonMuxOptions());
			tui.start();
			await terminal.waitForRender();
			terminal.clearWrites();
			const fullRedraws = tui.fullRedraws;
			const viewportRepaints = tui.muxViewportRepaints;

			tui.requestThemeRepaint();
			await terminal.waitForRender();

			const writes = terminal.getWrites();
			assert.strictEqual(countOccurrences(writes, ROW_CLEAR), terminal.rows, "win32 repaints the visible rows");
			assert.strictEqual(countOccurrences(writes, SCREEN_CLEAR), 0, "win32 theme repaint must not clear screen");
			assert.strictEqual(
				countOccurrences(writes, SCROLLBACK_CLEAR),
				0,
				"win32 theme repaint must not clear scrollback",
			);
			assert.strictEqual(tui.fullRedraws, fullRedraws);
			assert.strictEqual(tui.muxViewportRepaints, viewportRepaints + 1);
			assertFrameBalanced(writes);
			tui.stop();
		});
	});

	it("sends the same bytes as requestRender(true) on a direct non-Windows terminal", async () => {
		await withPlatform("linux", async () => {
			const run = async (action: (tui: TUI) => void): Promise<string> => {
				const terminal = new LoggingVirtualTerminal(40, 6);
				const tui = textTui(terminal, nonMuxOptions());
				tui.start();
				await terminal.waitForRender();
				terminal.clearWrites();
				action(tui);
				await terminal.waitForRender();
				const writes = terminal.getWrites();
				tui.stop();
				return writes;
			};
			const forced = await run((tui) => tui.requestRender(true));
			const themed = await run((tui) => tui.requestThemeRepaint());
			assert.strictEqual(themed, forced, "a direct terminal keeps the full-repaint bytes");
			assert.ok(themed.includes(SCREEN_CLEAR));
			assert.ok(themed.includes(SCROLLBACK_CLEAR));
		});
	});

	it("keeps the fullscreen renderer's full repaint", async () => {
		const run = async (action: (tui: TuiAltScreen) => void): Promise<string> => {
			const terminal = new LoggingVirtualTerminal(40, 6);
			const tui = new TuiAltScreen(terminal, false, undefined, { mouse: false });
			const component = new StaticComponent();
			component.lines = TRANSCRIPT;
			tui.addChild(component);
			tui.start();
			await terminal.waitForRender();
			terminal.clearWrites();
			action(tui);
			await terminal.waitForRender();
			const writes = terminal.getWrites();
			tui.stop();
			return writes;
		};
		const forced = await run((tui) => tui.requestRender(true));
		const themed = await run((tui) => tui.requestThemeRepaint());
		assert.strictEqual(themed, forced, "fullscreen keeps the full repaint bytes");
	});
});

class PaneTerminal extends LoggingVirtualTerminal {
	async queryResizedCursor(): Promise<ScreenPosition | undefined> {
		await this.flush();
		const row = this.getViewport().findLastIndex((line) => line.startsWith(">")) + 1;
		return { row, column: this.getCursorPosition().x + 1 };
	}
}

const GREEN = "\x1b[38;2;0;255;0m";
const GREEN_RGB = 0x00ff00;

describe("TUI theme repaint fallback cases (senpi#9960)", () => {
	it("paints every visible row with the new colors when a theme change and resize land in one frame", async () => {
		const paragraph = "one two three four five six seven eight nine ten eleven twelve thirteen fourteen";
		const terminal = new PaneTerminal(100, 40);
		const component = new StaticComponent();
		component.lines = Array.from({ length: 60 }, (_, index) =>
			index % 7 === 3
				? "LINE-" + String(index).padStart(2, "0") + " " + paragraph
				: "LINE-" + String(index).padStart(2, "0"),
		);
		let green = false;
		const originalRender = component.render.bind(component);
		const colored = {
			render: (_width: number) => {
				const color = green ? GREEN : "\x1b[38;2;255;0;0m";
				return originalRender(0).map((line) => color + line + "\x1b[39m");
			},
			invalidate: () => {},
		};
		const editor = {
			render: (width: number) => {
				const color = green ? GREEN : "\x1b[38;2;255;0;0m";
				return ["─".repeat(width), "> \x1b_pi:c\x07", "─".repeat(width)].map((line) => color + line + "\x1b[39m");
			},
			invalidate: () => {},
		};
		const tui = new TUI(terminal, muxOptions());
		tui.addChild(colored);
		tui.addChild(editor);
		tui.start();
		await terminal.waitForRender();
		terminal.clearWrites();
		green = true;
		terminal.resize(53, 12);
		tui.requestThemeRepaint();
		await terminal.waitForRender();
		await terminal.waitForRender();
		assert.strictEqual(
			countOccurrences(terminal.getWrites(), FRAME_BEGIN),
			2,
			"a theme change after resize placement takes the placement frame and one viewport repaint frame",
		);
		const colors = terminal.getViewportCellForegrounds();
		const viewport = terminal.getViewport();
		for (let row = 0; row < viewport.length; row++) {
			const line = viewport[row] ?? "";
			if (line.trim() === "") continue;
			assert.deepStrictEqual(
				colors[row],
				{ rgb: true, color: GREEN_RGB },
				"visible row " + row + " has the new color",
			);
		}
		tui.stop();
	});

	it("lets a resize satisfy a focus repaint in one frame, as before", async () => {
		await withEnv({ TMUX: "/tmp/tmux-test,1,0" }, async () => {
			const paragraph = "one two three four five six seven eight nine ten eleven twelve thirteen fourteen";
			const terminal = new PaneTerminal(100, 40);
			const component = new StaticComponent();
			component.lines = Array.from({ length: 60 }, (_, index) =>
				index % 7 === 3
					? "LINE-" + String(index).padStart(2, "0") + " " + paragraph
					: "LINE-" + String(index).padStart(2, "0"),
			);
			const editor = {
				render: (width: number) => ["─".repeat(width), "> \x1b_pi:c\x07", "─".repeat(width)],
				invalidate: () => {},
			};
			const tui = new TUI(terminal, muxOptions());
			tui.addChild(component);
			tui.addChild(editor);
			tui.start();
			await terminal.waitForRender();
			terminal.clearWrites();

			terminal.sendInput("\x1b[I");
			terminal.resize(53, 12);
			await terminal.waitForRender();
			await terminal.flush();

			assert.strictEqual(
				countOccurrences(terminal.getWrites(), FRAME_BEGIN),
				1,
				"the focus repaint is satisfied by the resize placement frame",
			);
			tui.stop();
		});
	});

	for (const [reason, ask] of [
		["a theme change", (tui: TUI, _terminal: LoggingVirtualTerminal) => tui.requestThemeRepaint()],
		[
			"a regained focus",
			(tui: TUI, terminal: LoggingVirtualTerminal) => {
				terminal.sendInput("\x1b[I");
				tui.requestRender();
			},
		],
	] as const) {
		it(`keeps every row added in the same frame as ${reason}, once`, async () => {
			for (const added of [1, 3, 6, 20]) {
				const terminal = new LoggingVirtualTerminal(40, 6);
				const tui = new TUI(terminal, muxOptions());
				const component = new StaticComponent();
				const row = (index: number) => "row-" + String(index).padStart(3, "0") + "-";
				component.lines = Array.from({ length: 40 }, (_, index) => row(index));
				tui.addChild(component);
				tui.start();
				await terminal.waitForRender();
				const fullRedraws = tui.fullRedraws;

				component.lines = Array.from({ length: 40 + added }, (_, index) => row(index));
				ask(tui, terminal);
				await terminal.waitForRender();

				const pane = terminal.getScrollBuffer().filter((line) => line.startsWith("row-"));
				assert.deepStrictEqual(
					pane.map((line) => line.trimEnd()),
					component.lines,
					added + " new rows: every row is in the pane once and in order",
				);
				assert.strictEqual(tui.fullRedraws, fullRedraws, "no full redraw");
				tui.stop();
			}
		});
	}

	it("repaints a frame shorter than the pane without a full render", async () => {
		const terminal = new LoggingVirtualTerminal(40, 6);
		const tui = new TUI(terminal, muxOptions());
		const component = new StaticComponent();
		component.lines = ["only row one", "only row two", "only row three"];
		tui.addChild(component);
		tui.start();
		await terminal.waitForRender();
		terminal.clearWrites();
		const fullRedraws = tui.fullRedraws;
		const viewportRepaints = tui.muxViewportRepaints;

		tui.requestThemeRepaint();
		await terminal.waitForRender();

		const writes = terminal.getWrites();
		assert.strictEqual(countOccurrences(writes, SCREEN_CLEAR), 0);
		assert.strictEqual(countOccurrences(writes, SCROLLBACK_CLEAR), 0);
		assert.strictEqual(countOccurrences(writes, ROW_CLEAR), terminal.rows);
		assert.strictEqual(tui.fullRedraws, fullRedraws);
		assert.strictEqual(tui.muxViewportRepaints, viewportRepaints + 1);
		assertFrameBalanced(writes);
		tui.stop();
	});

	it("paints a first frame once even when a theme repaint is requested before it", async () => {
		const terminal = new LoggingVirtualTerminal(40, 6);
		const tui = textTui(terminal, muxOptions());
		tui.start();
		tui.requestThemeRepaint();
		await terminal.waitForRender();
		await terminal.waitForRender();
		const writes = terminal.getWrites();
		assert.strictEqual(countOccurrences(writes, "transcript row 0"), 1, "the first frame is not duplicated");
		assert.strictEqual(countOccurrences(writes, SCREEN_CLEAR), 0);
		assert.strictEqual(countOccurrences(writes, SCROLLBACK_CLEAR), 0);
		tui.stop();
	});
});
