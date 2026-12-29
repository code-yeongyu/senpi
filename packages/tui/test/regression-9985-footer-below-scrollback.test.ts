import assert from "node:assert";
import { describe, it } from "node:test";
import { Container, Text, TUI } from "../src/index.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

/**
 * Regression senpi#9985: a frame shorter than the screen that grows past it must not scroll the old
 * editor/footer into the terminal's scrollback. The insert-scroll fast path is only sound when the
 * visible viewport top advances by the same amount the terminal scrolls.
 */
function build(rows: number, cols: number, initialDoc: number) {
	const terminal = new VirtualTerminal(cols, rows);
	const ui = new TUI(terminal, { muxDetector: () => false });
	const transcript = new Container();
	const doc = new Text(Array.from({ length: initialDoc }, (_, index) => `doc line ${index}`).join("\n"), 0, 0);
	const live = new Text("", 0, 0);
	const queued = new Container();
	transcript.addChild(doc);
	transcript.addChild(live);
	transcript.addChild(queued);
	ui.addChild(transcript);
	ui.addChild(new Container());
	ui.addChild(new Text("LIVE_EDITOR", 0, 0));
	const footer = new Text("LIVE_FOOTER_MAIN\nLIVE_FOOTER_STATUS", 0, 0);
	ui.addChild(footer);
	ui.start();
	ui.renderNow();
	return { terminal, ui, doc, live, queued, footer };
}

function footerRows(buffer: readonly string[]): number[] {
	return buffer.map((row, index) => (row.startsWith("LIVE_FOOTER_STATUS") ? index : -1)).filter((index) => index >= 0);
}

function assertFooterIsLast(buffer: readonly string[], context: string): void {
	const rows = buffer.map((row) => row.trimEnd());
	const footers = footerRows(rows);
	assert.strictEqual(
		footers.length,
		1,
		`${context}: the footer appears once in the buffer, got ${JSON.stringify(rows)}`,
	);
	const lastNonEmpty = rows.findLastIndex((row) => row.length > 0);
	assert.strictEqual(footers[0], lastNonEmpty, `${context}: no content remains below the footer`);
	assert.strictEqual(
		rows.filter((row) => row === "LIVE_EDITOR").length,
		1,
		`${context}: the editor enters scrollback at most once (on screen), got ${JSON.stringify(rows)}`,
	);
	assert.strictEqual(
		rows.filter((row) => row.startsWith("LIVE_FOOTER_MAIN")).length,
		1,
		`${context}: the footer main row enters scrollback at most once (on screen), got ${JSON.stringify(rows)}`,
	);
}

describe("a short frame that grows past the screen (#9985)", () => {
	it("keeps the old editor and footer out of scrollback", async () => {
		const { terminal, ui, live, queued } = build(13, 99, 7);
		await terminal.flush();
		assertFooterIsLast(terminal.getScrollBuffer(), "initial short frame");

		live.setText("eval py detached");
		const queue = ["eval py queued", ...Array.from({ length: 8 }, (_, index) => `queued line ${index}`)];
		queued.addChild(new Text(queue.join("\n"), 0, 0));
		ui.renderNow();
		await terminal.flush();

		const expected = [
			...Array.from({ length: 7 }, (_, index) => `doc line ${index}`),
			"eval py detached",
			...queue,
			"LIVE_EDITOR",
			"LIVE_FOOTER_MAIN",
			"LIVE_FOOTER_STATUS",
		];
		assert.deepStrictEqual(
			terminal.getScrollBuffer().map((row) => row.trimEnd()),
			expected,
			"scrollback has only the scrolled-out transcript rows; the live area appears once at the bottom",
		);
		assert.deepStrictEqual(
			terminal.getViewport().map((row) => row.trimEnd()),
			expected.slice(-13),
		);
		ui.stop();
	});

	it("holds the invariant through random interleavings of updates, detach/queue changes, resize and scroll", async () => {
		for (let seed = 1; seed <= 20; seed++) {
			let state = seed >>> 0;
			const random = () => {
				state = (state * 1664525 + 1013904223) >>> 0;
				return state / 4294967296;
			};
			const rows = 6 + Math.floor(random() * 9);
			const cols = 32 + Math.floor(random() * 30);
			let docLines = Math.floor(random() * 6);
			const { terminal, ui, doc, live, queued, footer } = build(rows, cols, docLines);
			await terminal.flush();
			assertFooterIsLast(terminal.getScrollBuffer(), `seed ${seed} initial`);

			let queuedRows = 0;
			let liveMode: "empty" | "running" | "detached" = "empty";
			let tick = 0;
			for (let step = 0; step < 24; step++) {
				const choice = random();
				if (choice < 0.2) {
					docLines = Math.min(30, docLines + 1 + Math.floor(random() * 4));
					doc.setText(Array.from({ length: docLines }, (_, index) => `doc line ${index}`).join("\n"));
				} else if (choice < 0.38) {
					docLines = Math.max(0, docLines - (1 + Math.floor(random() * 4)));
					doc.setText(Array.from({ length: docLines }, (_, index) => `doc line ${index}`).join("\n"));
				} else if (choice < 0.52) {
					liveMode = "running";
					live.setText(Array.from({ length: 8 }, (_, index) => `tool row ${index} ${++tick}`).join("\n"));
				} else if (choice < 0.64) {
					liveMode = "detached";
					live.setText(`detached ${++tick}`);
				} else if (choice < 0.76) {
					queuedRows = Math.min(8, queuedRows + 1 + Math.floor(random() * 3));
					queued.clear();
					if (queuedRows > 0) {
						queued.addChild(
							new Text(Array.from({ length: queuedRows }, (_, index) => `queued row ${index}`).join("\n"), 0, 0),
						);
					}
				} else if (choice < 0.84) {
					queuedRows = Math.max(0, queuedRows - 2);
					queued.clear();
					if (queuedRows > 0) {
						queued.addChild(
							new Text(Array.from({ length: queuedRows }, (_, index) => `queued row ${index}`).join("\n"), 0, 0),
						);
					}
				} else if (choice < 0.9) {
					footer.setText(`LIVE_FOOTER_MAIN\nLIVE_FOOTER_STATUS ${++tick}`);
				} else if (choice < 0.96) {
					terminal.resize(28 + Math.floor(random() * 40), 5 + Math.floor(random() * 10));
				} else if (choice < 0.98) {
					ui.setScrollbackReplayHold(true);
				} else {
					ui.setScrollbackReplayHold(false);
					ui.catchUpScrollback();
				}
				ui.renderNow();
				await terminal.flush();
				assertFooterIsLast(
					terminal.getScrollBuffer(),
					`seed ${seed} step ${step} ${liveMode} doc=${docLines} queued=${queuedRows}`,
				);
			}
			ui.stop();
		}
	});
});
