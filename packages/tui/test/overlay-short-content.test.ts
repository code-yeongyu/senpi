import assert from "node:assert";
import { describe, it } from "node:test";
import { VStack } from "../src/components/v-stack.ts";
import { Text } from "../src/components/text.ts";
import type { Component, TUI } from "../src/tui.ts";
import { TuiAltScreen } from "../src/tui-alt-screen.ts";
import { TuiMainScreen } from "../src/tui-main-screen.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

class SimpleContent implements Component {
	private lines: string[];

	constructor(lines: string[]) {
		this.lines = lines;
	}

	render(): string[] {
		return this.lines;
	}
	invalidate() {}
}

class SimpleOverlay implements Component {
	render(): string[] {
		return ["OVERLAY_TOP", "OVERLAY_MID", "OVERLAY_BOT"];
	}
	invalidate() {}
}

class EmptyTarget implements Component {
	render(): string[] {
		return [];
	}
	invalidate() {}
}

describe("TUI overlay with short content", () => {
	it("should render overlay when content is shorter than terminal height", async () => {
		// Terminal has 24 rows, but content only has 3 lines
		const terminal = new VirtualTerminal(80, 24);
		const tui: TUI = new TuiMainScreen(terminal);

		// Only 3 lines of content
		tui.addChild(new SimpleContent(["Line 1", "Line 2", "Line 3"]));

		// Show overlay centered - should be around row 10 in a 24-row terminal
		const overlay = new SimpleOverlay();
		tui.showOverlay(overlay);

		// Trigger render
		tui.start();
		await terminal.waitForRender();

		const viewport = terminal.getViewport();
		const hasOverlay = viewport.some((line) => line.includes("OVERLAY"));

		console.log("Terminal rows:", terminal.rows);
		console.log("Content lines: 3");
		console.log("Overlay visible:", hasOverlay);

		if (!hasOverlay) {
			console.log("\nViewport contents:");
			for (let i = 0; i < viewport.length; i++) {
				console.log(`  [${i}]: "${viewport[i]}"`);
			}
		}

		assert.ok(hasOverlay, "Overlay should be visible when content is shorter than terminal");

		tui.stop();
	});

	it("suppresses a target-anchored overlay when there is no headroom above it", async () => {
		const terminal = new VirtualTerminal(40, 6);
		const tui = new TuiAltScreen(terminal);
		const editor = new Text("EDITOR", 0, 0);
		tui.setLayoutRoot(new VStack([{ component: editor, basis: "auto", minSize: 1 }]));
		tui.start();
		try {
			await terminal.waitForRender();
			tui.showOverlay(new Text("DRAWER", 0, 0), { target: editor, width: 10, maxHeight: 5 });
			await terminal.waitForRender();
			assert.ok(
				!terminal.getViewport().some((line) => line.includes("DRAWER")),
				"An overlay with zero rows above its target must not paint",
			);
			assert.strictEqual(terminal.getViewport()[0]?.trimEnd(), "EDITOR");
		} finally {
			tui.stop();
		}
	});

	it("suppresses a target-anchored overlay when the target has no visible box", async () => {
		const terminal = new VirtualTerminal(40, 6);
		const tui = new TuiAltScreen(terminal);
		const empty = new EmptyTarget();
		tui.setLayoutRoot(new VStack([{ component: empty, basis: "auto", minSize: 0 }]));
		tui.start();
		try {
			await terminal.waitForRender();
			tui.showOverlay(new Text("DRAWER", 0, 0), { target: empty, width: 10, maxHeight: 5 });
			await terminal.waitForRender();
			assert.ok(
				!terminal.getViewport().some((line) => line.includes("DRAWER")),
				"An overlay without an anchor must not fall back to a centered placement",
			);
		} finally {
			tui.stop();
		}
	});
});
