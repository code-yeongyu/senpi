import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { TuiAltScreen, TuiMainScreen } from "../src/index.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

const chunkSize = 1024 * 1024;

class WireTerminal extends VirtualTerminal {
	readonly writes: string[] = [];

	override write(data: string): void {
		// Each stdout write is encoded separately. Joining raw strings first can hide a split pair.
		const wire = Buffer.from(data).toString();
		this.writes.push(wire);
		super.write(wire);
	}
}

// Pad a hyperlink target, not the visible text, so both glyphs fit on a short terminal row.
function row(first: number, second: number): string {
	const link = (size: number) => `\x1b]8;;https://example.com/${"x".repeat(size)}\x07`;
	return `${link(first)}🙂${link(second)}🌱\x1b]8;;\x07end`;
}

async function paint(mode: "regular" | "fullscreen", frame: "full" | "differential", line: string) {
	const terminal = new WireTerminal(24, 3);
	const tui = mode === "regular" ? new TuiMainScreen(terminal) : new TuiAltScreen(terminal);
	let text = "before";
	tui.addChild({ render: () => [text, "unchanged"], invalidate() {} });
	tui.start();
	try {
		if (frame === "differential") tui.renderNow();
		terminal.writes.length = 0;
		text = line;
		tui.renderNow();
		await terminal.flush();
		const output = terminal.writes.join("");
		if (mode === "regular") assert.ok(terminal.writes.every((write) => write.length <= chunkSize));
		assert.equal(output.split("\x1b[?2026h").length, 2);
		assert.equal(output.split("\x1b[?2026l").length, 2);
		if (frame === "differential") assert.ok(!output.includes("\x1b[2J"));
		assert.deepEqual(terminal.getViewport(), ["🙂🌱end", "unchanged", ""]);
		assert.ok(output.includes(line), "the wire must preserve both links and their text");
		return output;
	} finally {
		tui.stop({ preserveScreen: true });
	}
}

// senpi#9109: shortening a chunk must also move the start of the next one.
for (const mode of ["regular", "fullscreen"] as const) {
	for (const frame of ["full", "differential"] as const) {
		describe(`${mode} ${frame} frame`, () => {
			for (const start of [chunkSize - 2, chunkSize - 1, chunkSize]) {
				it(`preserves consecutive emoji at and around write boundaries starting at ${start}`, async () => {
					// Measure the frame prefix so changes to cursor or style resets don't move the test case.
					const sample = await paint(mode, frame, row(0, 0));
					const first = sample.indexOf("🙂");
					const gap = sample.indexOf("🌱") - first;
					const stride = start === chunkSize - 1 ? chunkSize - 1 : chunkSize;
					await paint(mode, frame, row(start - first, stride - gap));
				});
			}
		});
	}
}
