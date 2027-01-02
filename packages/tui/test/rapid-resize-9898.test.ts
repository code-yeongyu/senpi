import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { tmuxPaneReader } from "../src/pane-text.ts";
import { placeAfterResize, type PaintedFrame, type ScreenPosition } from "../src/resize-placement.ts";
import { TUI } from "../src/tui.ts";
import { LoggingVirtualTerminal, muxOptions, StaticComponent } from "./mux-scrollback-harness.ts";

class CursorPaneTerminal extends LoggingVirtualTerminal {
	async queryResizedCursor(): Promise<ScreenPosition | undefined> {
		await this.flush();
		const viewport = this.getViewport();
		const row = viewport.findLastIndex((line) => line.startsWith("❯")) + 1;
		return { row: row > 0 ? row : Math.min(this.rows, viewport.length), column: this.getCursorPosition().x + 1 };
	}
}

function liveFooter(width: number, tick: number): string[] {
	const hdr = `── • Working (${tick}s • esc to interrupt) `;
	return [
		"",
		" Tip: Use /efforts <level> to set effort.",
		"",
		(hdr + "─".repeat(Math.max(0, width - hdr.length))).slice(0, width),
		"❯ \x1b_pi:c\x07",
		"─".repeat(width),
		`…/lab • 1.2K/1M (0.1%) (auto) slow`.slice(0, width),
	];
}

describe("rapid mux resize scrollback preservation (senpi#9898)", () => {
	it("clears trailing free rows after a mux resize with ED0 instead of blank CRLF lines", async () => {
		const terminal = new CursorPaneTerminal(46, 27);
		const tui = new TUI(terminal, muxOptions());
		const body = new StaticComponent();
		body.lines = Array.from({ length: 30 }, (_, i) => `answer 1 line ${i + 1}`);
		const footer = new StaticComponent();
		footer.render = (w) => liveFooter(w, 0);
		tui.addChild(body);
		tui.addChild(footer);
		tui.start();
		try {
			await terminal.waitForRender();
			terminal.clearWrites();
			terminal.resize(160, 50);
			tui.requestRender();
			await terminal.waitForRender();
			await terminal.waitForRender();
			const writes = terminal.getWrites();
			assert.ok(writes.includes("\x1b[J"), "renderAfterMuxResize should clear free rows below text with CSI J");
		} finally {
			tui.stop();
		}
	});

	it("keeps exactly one input and status line when content grows above prevViewportTop after widening", async () => {
		const terminal = new CursorPaneTerminal(46, 27);
		const tui = new TUI(terminal, muxOptions());
		let answerLines = Array.from(
			{ length: 22 },
			(_, i) => `answer 1 line ${i + 1} with extra text so it wraps on narrow`,
		);
		let tick = 0;
		const body = new StaticComponent();
		body.render = (w) => {
			const out: string[] = [];
			for (const l of answerLines) {
				for (let off = 0; off < l.length; off += w) out.push(l.slice(off, off + w));
			}
			return out;
		};
		const footer = new StaticComponent();
		footer.render = (w) => liveFooter(w, tick);
		tui.addChild(body);
		tui.addChild(footer);
		tui.start();
		try {
			await terminal.waitForRender();
			for (const [w, h] of [
				[40, 27],
				[36, 27],
				[46, 27],
				[160, 50],
				[46, 14],
				[46, 27],
				[160, 50],
			]) {
				tick++;
				answerLines = [...answerLines, `answer 1 line ${answerLines.length + 1}`];
				terminal.resize(w, h);
				tui.requestRender();
				await terminal.waitForRender();
				await terminal.waitForRender();
				answerLines = [
					...answerLines.slice(0, -1),
					`${answerLines.at(-1)} extended`,
					`answer 1 line ${answerLines.length + 1}`,
				];
				tick++;
				tui.requestRender();
				await terminal.waitForRender();
			}
			const history = terminal.getScrollBuffer();
			const prompts = history.filter((l) => l.trim() === "❯").length;
			const statuses = history.filter((l) => l.includes("(auto)")).length;
			assert.strictEqual(prompts, 1, `expected 1 prompt line in scrollback, got ${prompts}`);
			assert.strictEqual(statuses, 1, `expected 1 status line in scrollback, got ${statuses}`);
		} finally {
			tui.stop();
		}
	});

	it("placeAfterResize does not drop new answer rows inserted above a pushed-off Tip, and ignores changes far above", () => {
		const farRows = Array.from({ length: 60 }, (_, i) => `old-history-line-${i}`);
		const oldRows = [
			...farRows,
			"answer 2 line 13",
			"answer 2 line 14",
			"Tip: Rotate through favorite models with ctrl+p.",
			"── • Working (1s • esc to interrupt) ──",
			"❯",
			"────────────────────",
			"status line",
		];
		const frame: PaintedFrame = {
			rows: oldRows,
			cursorRow: oldRows.length - 3,
			cursorColumn: 2,
			floor: 50,
		};
		const newRows = [
			...farRows.map((l, i) => (i === 5 ? "changed-far-above-history-line-5" : l)),
			"answer 2 line 13",
			"answer 2 line 14",
			"answer 2 line 15",
			"answer 2 line 16",
			"answer 2 line 17",
			"Tip: Rotate through favorite models with ctrl+p.",
			"── • Working (2s • esc to interrupt) ──",
			"❯",
			"────────────────────",
			"status line",
		];
		const placement = placeAfterResize(frame, { row: 2, column: 2 }, 46, 5, newRows);
		assert.ok(placement !== undefined, "expected valid placement");
		assert.strictEqual(
			newRows[placement.next],
			"answer 2 line 15",
			`expected placement to start at answer 2 line 15, got ${newRows[placement.next]}`,
		);
		assert.ok(placement.next >= 60, "change far above screen must not rewind placement into old history");
	});
});

describe("tmuxPaneReader ownership verification (senpi#9898)", () => {
	it("returns undefined when another multiplexer owns the terminal despite leaked TMUX_PANE", () => {
		for (const extra of [
			{ HC_TERMINAL_ID: "t1" },
			{ HERDR_PANE_ID: "p1" },
			{ HERDR_ENV: "1" },
			{ ZELLIJ: "0" },
			{ STY: "1234.pts-0" },
		]) {
			const reader = tmuxPaneReader({ env: { TMUX: "/tmp/tmux-1000/default,1,0", TMUX_PANE: "%3", ...extra } });
			assert.strictEqual(reader, undefined, `expected undefined with ${Object.keys(extra)[0]}`);
		}
	});

	it("rejects a foreign TMUX_PANE whose pane_tty rdev differs from stdout and stops querying tmux", async () => {
		let calls = 0;
		const reader = tmuxPaneReader({
			env: { TMUX: "/tmp/tmux-1000/default,1,0", TMUX_PANE: "%9" },
			stdoutRdev: () => 42,
			ttyRdev: (ttyPath) => (ttyPath === "/dev/pts/5" ? 99 : undefined),
			execTmux: (_args, cb) => {
				calls++;
				cb(null, "80 24 /dev/pts/5\n" + "line\n".repeat(24));
			},
		});
		assert.ok(reader !== undefined);
		assert.strictEqual(await reader(), undefined);
		assert.strictEqual(await reader(), undefined);
		assert.strictEqual(calls, 1, "foreign pane mismatch should latch without re-spawning tmux");
	});

	it("reads the pane when TMUX_PANE pane_tty rdev matches stdout", async () => {
		const reader = tmuxPaneReader({
			env: { TMUX: "/tmp/tmux-1000/default,1,0", TMUX_PANE: "%4" },
			stdoutRdev: () => 42,
			ttyRdev: (ttyPath) => (ttyPath === "/dev/pts/7" ? 42 : undefined),
			execTmux: (_args, cb) => {
				cb(null, "40 4 /dev/pts/7\na\nb\nc\nd\n");
			},
		});
		assert.ok(reader !== undefined);
		const pane = await reader();
		assert.deepStrictEqual(pane, { columns: 40, height: 4, rows: ["a", "b", "c", "d"] });
	});
});
