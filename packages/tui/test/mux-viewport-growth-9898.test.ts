import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ScreenPosition } from "../src/resize-placement.ts";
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

describe("multiplexer viewport growth and above-viewport edits (senpi#9898)", () => {
	it("scrolls top viewport row into history instead of overwriting it on above-viewport edit with growth", async () => {
		const terminal = new CursorPane(157, 14);
		const tui = new TUI(terminal, muxOptions());
		let toolState = "done";
		let n = 56;
		const body = new StaticComponent();
		body.render = () => {
			const out: string[] = [];
			for (let i = 0; i < n; i++) {
				if (i === 10) out.push(`T0010 tool ${toolState}`);
				out.push(`L${String(i).padStart(4, "0")} body text`);
			}
			return out;
		};
		const foot = new StaticComponent();
		foot.render = (w) => ["", "── • Working (1s) ──", "❯ \x1b_pi:c\x07", "─".repeat(w), "…/lab (auto)"];
		tui.addChild(body);
		tui.addChild(foot);
		tui.start();
		try {
			await terminal.waitForRender();
			terminal.resize(157, 10);
			tui.requestRender();
			await terminal.waitForRender();
			await terminal.waitForRender();
			terminal.resize(157, 14);
			tui.requestRender();
			await terminal.waitForRender();
			await terminal.waitForRender();
			// Fill until 1 free row remains, then trigger simultaneous above-viewport tool edit + growth
			n = 58;
			tui.requestRender();
			await terminal.waitForRender();
			toolState = "running";
			n = 60;
			tui.requestRender();
			await terminal.waitForRender();
			const history = terminal.getScrollBuffer().join("\n");
			for (let i = 0; i < n; i++) {
				assert.ok(history.includes(`L${String(i).padStart(4, "0")}`), `lost row L${String(i).padStart(4, "0")}`);
			}
		} finally {
			tui.stop();
		}
	});

	it("preserves every line across alternating 46x14 and 160x50 resizes with growing lines and ticking Working row", async () => {
		const rng = (seed: number) => () => {
			seed |= 0;
			seed = (seed + 0x6d2b79f5) | 0;
			let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
			t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
			return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
		};
		const r = rng(6);
		const pick = (a: number, b: number) => a + Math.floor(r() * (b - a + 1));
		const terminal = new CursorPane(46, 27);
		const tui = new TUI(terminal, muxOptions());
		let tick = 0;
		let n = pick(5, 45);
		const lengths: number[] = [];
		const makeLine = (i: number) => {
			lengths[i] ??= pick(0, 5);
			return `L${String(i).padStart(4, "0")}` + " some words".repeat(lengths[i]);
		};
		const body = new StaticComponent();
		body.render = (w) => {
			const out: string[] = [];
			for (let i = 0; i < n; i++) {
				const line = makeLine(i);
				for (let k = 0; k < line.length; k += w) out.push(line.slice(k, k + w));
			}
			return out;
		};
		const foot = new StaticComponent();
		foot.render = (w) => {
			const head = `── • Working (${tick}s • esc to interrupt) `;
			return [
				"",
				(head + "─".repeat(Math.max(0, w - head.length))).slice(0, w),
				"❯ \x1b_pi:c\x07",
				"─".repeat(w),
				"…/lab • 1.2K/1M (auto)".slice(0, w),
			];
		};
		tui.addChild(body);
		tui.addChild(foot);
		tui.start();
		try {
			await terminal.waitForRender();
			const sizes = [
				[46, 27],
				[46, 14],
				[110, 40],
				[160, 50],
			] as const;
			const a = sizes[pick(0, 1)];
			const b = sizes[pick(2, 3)];
			let on = false;
			const steps = pick(8, 24);
			for (let s = 0; s < steps; s++) {
				tick++;
				if (s < steps / 2) n += pick(0, 6);
				if (r() < 0.8) {
					on = !on;
					const q = on ? b : a;
					if (r() < 0.3) terminal.resize(q[0], terminal.rows);
					terminal.resize(q[0], q[1]);
				}
				tui.requestRender();
				await terminal.waitForRender();
				if (r() < 0.6) await terminal.waitForRender();
				if (r() < 0.6) {
					tick++;
					n += pick(0, 2);
					tui.requestRender();
					await terminal.waitForRender();
				}
			}
			await terminal.waitForRender();
			await terminal.waitForRender();
			const history = terminal.getScrollBuffer();
			const seen = new Set<string>();
			for (const line of history) {
				const m = /^(L\d{4})/.exec(line);
				if (m) seen.add(m[1]);
			}
			for (let i = 0; i < n; i++) {
				const tok = `L${String(i).padStart(4, "0")}`;
				assert.ok(seen.has(tok), `missing ${tok} after alternating 46x14/160x50 resizes`);
			}
			assert.strictEqual(history.filter((line) => line.trim() === "❯").length, 1, "must keep exactly one prompt");
		} finally {
			tui.stop();
		}
	});
	it("does not trigger resize free-row replay on ordinary non-resize growth above the viewport", async () => {
		const rng = (seed: number) => () => {
			seed |= 0;
			seed = (seed + 0x6d2b79f5) | 0;
			let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
			t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
			return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
		};
		const r = rng(91);
		const pick = (a: number, b: number) => a + Math.floor(r() * (b - a + 1));
		const width = pick(40, 120);
		const height = pick(10, 40);
		const terminal = new LoggingVirtualTerminal(width, height);
		const tui = new TUI(terminal, muxOptions());
		let tick = 0;
		const n = pick(2, 12);
		let toolRows = pick(1, 6);
		let liveRows = pick(4, 14);
		const headRows = pick(1, 30);
		const body = new StaticComponent();
		body.render = () => [
			...Array.from({ length: headRows }, (_, i) => `H${String(i).padStart(4, "0")} head`),
			...Array.from({ length: toolRows }, (_, i) => `T${String(i).padStart(4, "0")} tool row`),
			...Array.from({ length: n }, (_, i) => `L${String(i).padStart(4, "0")} answer`),
		];
		const foot = new StaticComponent();
		foot.render = () => [
			"",
			`LIVE working ${tick}s`,
			...Array.from({ length: liveRows }, (_, i) => `LIVE card ${i}${i === 0 ? ` ${tick}` : ""}`),
			"❯ _pi:c",
			"LIVE status",
		];
		tui.addChild(body);
		tui.addChild(foot);
		tui.start();
		try {
			await terminal.waitForRender();
			const steps = pick(8, 30);
			for (let s = 0; s < steps; s++) {
				tick++;
				if (r() < 0.5) toolRows += pick(1, 3);
				if (r() < 0.1) liveRows = Math.max(4, Math.min(14, liveRows + pick(-2, 2)));
				tui.requestRender();
				await terminal.waitForRender();
			}
			await terminal.waitForRender();
			const counts = new Map<string, number>();
			for (const line of terminal.getScrollBuffer()) {
				const m = /^([HTL]\d{4})/.exec(line);
				if (m) counts.set(m[1], (counts.get(m[1]) ?? 0) + 1);
			}
			const doubled = [...counts.entries()].filter(([, c]) => c > 1);
			assert.deepStrictEqual(doubled, [], "non-resize above-viewport growth must not duplicate rows");
		} finally {
			tui.stop();
		}
	});
});
