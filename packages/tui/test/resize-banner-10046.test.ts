import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { placeAfterResize, type ScreenPosition } from "../src/resize-placement.ts";
import { TUI } from "../src/tui.ts";
import { LoggingVirtualTerminal, muxOptions, StaticComponent } from "./mux-scrollback-harness.ts";

class CursorPane extends LoggingVirtualTerminal {
	async queryResizedCursor(): Promise<ScreenPosition | undefined> {
		await this.flush();
		const viewport = this.getViewport();
		const promptRow = viewport.findLastIndex((line) => line.startsWith("❯")) + 1;
		return {
			row: promptRow > 0 ? promptRow : Math.min(this.rows, viewport.length),
			column: this.getCursorPosition().x + 1,
		};
	}
}

describe("resize placement banner guard and changed footer handling (senpi#10046, senpi#9898)", () => {
	it("never jumps back to the startup banner when a matching footer tip disappears on resize (senpi#10046)", () => {
		const tip = "↳ Want the full story on any tip? Ask about it.";
		const width = 46;
		const answers = Array.from({ length: 180 }, (_, i) => `answer line ${String(i).padStart(3, "0")}`);
		const banner = ["senpi start", "", tip.slice(0, width), tip.slice(width), "", "[Context]"];
		const footer = (working: boolean) => [
			"",
			...(working ? [tip.slice(0, width), tip.slice(width)] : []),
			working ? "── • Working (6s • esc to interrupt) " : "── ",
			"❯ ",
			"─".repeat(width),
			"…/lab • 1.2K/1M (auto)",
		];
		const oldRows = [...banner, ...answers, ...footer(true)];
		const nextRows = [...banner, ...answers, ...footer(false)];
		const cursorRow = oldRows.findIndex((line) => line.startsWith("❯"));
		const bannerCutoff = banner.length + answers.length - 40;

		let checked = 0;
		for (const height of [6, 8, 10, 14, 27]) {
			for (let row = 1; row <= height; row++) {
				for (const floor of [0, cursorRow - 1, cursorRow - 2, cursorRow - 3, cursorRow - 4, cursorRow - 8]) {
					const placed = placeAfterResize(
						{ rows: oldRows, cursorRow, cursorColumn: 2, floor },
						{ row, column: 3 },
						width,
						height,
						nextRows,
					);
					if (!placed) continue;
					checked++;
					assert.ok(
						placed.next >= bannerCutoff,
						`height=${height} row=${row} floor=${floor} jumped back to row ${placed.next} of ${nextRows.length}`,
					);
				}
			}
		}
		assert.ok(checked > 0, "expected placements to be checked");
	});

	it("does not drop newly appended lines when a wrapped Working separator changes on shrink", () => {
		const answers = Array.from(
			{ length: 38 },
			(_, i) => `L${String(i).padStart(4, "0")} some words some words some words some words`,
		);
		const oldRows = [
			...answers,
			"",
			"── • Working (6s • esc to interrupt) " + "─".repeat(58),
			"❯",
			"─".repeat(95),
			"…/lab • 1.2K/1M (auto)",
		];
		const wrap = (line: string, w: number) => {
			const out: string[] = [];
			for (let i = 0; i < line.length; i += w) out.push(line.slice(i, i + w));
			return out;
		};
		const nextRows = [
			...answers.flatMap((line) => wrap(line, 45)),
			...wrap("L0038 some words some words some words", 45),
			"",
			("── • Working (7s • esc to interrupt) " + "─".repeat(20)).slice(0, 45),
			"❯",
			"─".repeat(45),
			"…/lab • 1.2K/1M (auto)",
		];
		const placed = placeAfterResize(
			{ rows: oldRows, cursorRow: oldRows.length - 3, cursorColumn: 2, floor: 31 },
			{ row: 7, column: 3 },
			45,
			10,
			nextRows,
		);
		assert.ok(placed !== undefined);
		const l38Index = nextRows.findIndex((line) => line.startsWith("L0038"));
		assert.ok(
			placed.next <= l38Index,
			`expected placement at or before L0038 (${l38Index}), got ${placed.next} (${nextRows[placed.next]})`,
		);
	});

	it("keeps all 24 look-alike table rows without banner replay when alternating 46x27 and 160x50", async () => {
		const tip = "↳ Want the full story on any tip? Ask about it.";
		const terminal = new CursorPane(160, 50);
		const tui = new TUI(terminal, muxOptions());
		let count = 7;
		let working = true;
		let tick = 1;
		const wrap = (line: string, w: number) => {
			const out: string[] = [];
			for (let i = 0; i < line.length; i += w) out.push(line.slice(i, i + w));
			return out;
		};
		const body = new StaticComponent();
		body.render = (w) => {
			const out = ["senpi start", "", ...wrap(tip, w), "", "[Context]"];
			for (let i = 1; i <= count; i++) {
				out.push(...wrap(`| done | seoul region one | nothing to report here | t1r${i} |`, w));
			}
			return out;
		};
		const foot = new StaticComponent();
		foot.render = (w) => [
			"",
			...(working ? wrap(tip, w) : []),
			((working ? `── • Working (${tick}s • esc to interrupt) ` : "── ") + "─".repeat(w)).slice(0, w),
			"❯ \x1b_pi:c\x07",
			"─".repeat(w),
			"…/lab • 1.2K/1M (auto)".slice(0, w),
		];
		tui.addChild(body);
		tui.addChild(foot);
		tui.start();
		try {
			await terminal.waitForRender();
			for (const [cols, rows, nextCount, stillWorking] of [
				[46, 27, 14, true],
				[160, 50, 21, true],
				[46, 27, 24, true],
				[160, 50, 24, false],
			] as const) {
				tick++;
				count = nextCount;
				working = stillWorking;
				terminal.resize(cols, rows);
				tui.requestRender();
				await terminal.waitForRender();
				await terminal.waitForRender();
			}
			const history = terminal.getScrollBuffer();
			assert.strictEqual(
				history.filter((line) => line.trim() === "[Context]").length,
				1,
				"startup banner must not be replayed",
			);
			const joined = history.join("\n");
			for (let i = 1; i <= 24; i++) {
				assert.ok(new RegExp(`\\bt1r${i}\\b`).test(joined), `missing table row t1r${i}`);
			}
		} finally {
			tui.stop();
		}
	});
});
