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

function seededRng(seed: number): () => number {
	let state = seed | 0;
	return () => {
		state = (state + 0x6d2b79f5) | 0;
		let t = Math.imul(state ^ (state >>> 15), 1 | state);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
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

	it("keeps one input/status line and zero doubled lines across seeded resize sequences with growing output and tool edits", async () => {
		for (const mode of ["idle", "grow", "tool"] as const) {
			for (let seed = 1; seed <= 20; seed++) {
				const rand = seededRng(seed);
				const pick = (a: number, b: number) => a + Math.floor(rand() * (b - a + 1));
				const terminal = new CursorPaneTerminal(46, 27);
				const tui = new TUI(terminal, muxOptions());
				let tick = 0;
				let count = pick(5, 45);
				const tok = (i: number) => `L${String(i).padStart(4, "0")}`;
				const widths: number[] = [];
				const line = (i: number) => {
					widths[i] ??= pick(0, 5);
					return tok(i) + " some words".repeat(widths[i]);
				};
				const tool = mode === "tool" ? { at: Math.max(1, count - pick(2, 30)), s: "running" } : undefined;
				const body = new StaticComponent();
				body.render = (w) => {
					const out: string[] = [];
					for (let i = 0; i < count; i++) {
						if (tool && tool.at === i) out.push(`T000${tool.at % 10} tool ${tool.s}`.slice(0, w));
						const l = line(i);
						for (let k = 0; k < l.length; k += w) out.push(l.slice(k, k + w));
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
					const steps = pick(3, 9);
					for (let s = 0; s < steps; s++) {
						tick++;
						if (mode !== "idle") count += pick(0, 4);
						if (tool && rand() < 0.5) tool.s = tool.s === "running" ? `done in ${tick}` : "running";
						if (rand() < 0.8) {
							terminal.resize(
								rand() < 0.35 ? terminal.columns : pick(30, 160),
								rand() < 0.35 ? terminal.rows : pick(10, 50),
							);
						}
						tui.requestRender();
						await terminal.waitForRender();
						if (rand() < 0.6) await terminal.waitForRender();
						if (mode !== "idle" && rand() < 0.6) {
							tick++;
							count += pick(0, 2);
							tui.requestRender();
							await terminal.waitForRender();
						}
					}
					await terminal.waitForRender();
					await terminal.waitForRender();
					const history = terminal.getScrollBuffer();
					const seen = new Map<string, number>();
					for (const row of history) {
						const m = /^(L\d{4})/.exec(row);
						if (m) seen.set(m[1], (seen.get(m[1]) ?? 0) + 1);
					}
					const doubled = [...seen.entries()].filter(([, c]) => c > 1);
					const prompts = history.filter((l) => l.trim() === "❯").length;
					const statuses = history.filter((l) => l.includes("(auto)")).length;
					assert.deepStrictEqual(doubled, [], `${mode} seed=${seed}: doubled lines`);
					assert.strictEqual(prompts, 1, `${mode} seed=${seed}: prompt count`);
					assert.strictEqual(statuses, 1, `${mode} seed=${seed}: status count`);
				} finally {
					tui.stop();
				}
			}
		}
	});

	it("placeAfterResize paints rows inserted above a pushed-off Tip, but does not rewind for an edited row above the screen", () => {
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
		const insertedRows = [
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
		const insPlacement = placeAfterResize(frame, { row: 2, column: 2 }, 46, 5, insertedRows);
		assert.ok(insPlacement !== undefined);
		assert.strictEqual(insertedRows[insPlacement.next], "answer 2 line 15");

		const editedAboveRows = [
			...farRows,
			"answer 2 line 13 (edited tool status)",
			"answer 2 line 14",
			"Tip: Rotate through favorite models with ctrl+p.",
			"── • Working (2s • esc to interrupt) ──",
			"❯",
			"────────────────────",
			"status line",
		];
		const editPlacement = placeAfterResize(frame, { row: 2, column: 2 }, 46, 5, editedAboveRows);
		assert.ok(editPlacement !== undefined);
		assert.strictEqual(
			editedAboveRows[editPlacement.next],
			"❯",
			"edited row already in scrollback must not be repainted",
		);
	});

	it("paints newly grown answer rows just above prevViewportTop when free rows sit below after resize", async () => {
		const terminal = new CursorPaneTerminal(46, 14);
		const tui = new TUI(terminal, muxOptions());
		let answer = ["answer 1 line 0", " a"];
		const body = new StaticComponent();
		body.render = (w) => {
			const out: string[] = [];
			for (const l of answer) {
				if (l === "") out.push("");
				else for (let off = 0; off < l.length; off += w) out.push(l.slice(off, off + w));
			}
			return out;
		};
		const footer = new StaticComponent();
		footer.render = (w) => liveFooter(w, 0);
		tui.addChild(body);
		tui.addChild(footer);
		tui.start();
		try {
			await terminal.waitForRender();
			terminal.resize(46, 9);
			tui.requestRender();
			await terminal.waitForRender();
			await terminal.waitForRender();
			terminal.resize(46, 27);
			tui.requestRender();
			await terminal.waitForRender();
			await terminal.waitForRender();
			answer = [
				"answer 1 line 0",
				" answer 1 line 1 with some more words so that it wraps on a narrow phone but not on a wide window",
				"",
				"answer 1 line 2",
			];
			tui.requestRender();
			await terminal.waitForRender();
			const history = terminal.getScrollBuffer().join("\n");
			assert.ok(history.includes("answer 1 line 1"), "grown answer line 1 must not be dropped");
			assert.ok(history.includes("answer 1 line 2"), "inserted answer line 2 must not be dropped");
			assert.strictEqual(
				terminal.getScrollBuffer().filter((l) => l.trim() === "❯").length,
				1,
				"must keep exactly one prompt line",
			);
		} finally {
			tui.stop();
		}
	});
});

describe("tmuxPaneReader ownership verification (senpi#9898)", () => {
	it("rejects a foreign TMUX_PANE whose pane_tty rdev differs from stdout and stops querying tmux", async () => {
		let calls = 0;
		const reader = tmuxPaneReader({
			env: { TMUX: "/tmp/tmux-1000/default,1,0", TMUX_PANE: "%9", HC_TERMINAL_ID: "t1" },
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

	it("still reads a real tmux pane running inside DoriTerm/herdr when pane_tty rdev matches stdout", async () => {
		const reader = tmuxPaneReader({
			env: { TMUX: "/tmp/tmux-1000/default,1,0", TMUX_PANE: "%4", HC_TERMINAL_ID: "t1", HERDR_ENV: "1" },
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
