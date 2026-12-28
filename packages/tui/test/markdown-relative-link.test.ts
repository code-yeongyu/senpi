import assert from "node:assert/strict";
import { afterEach, it } from "node:test";
import { Markdown } from "../src/components/markdown.ts";
import { resetCapabilitiesCache, setCapabilities } from "../src/terminal-image.ts";
import { TuiAltScreen } from "../src/tui-alt-screen.ts";
import { TuiMainScreen } from "../src/tui-main-screen.ts";
import { FrameTerminal } from "./frame-terminal.ts";
import { LoggingVirtualTerminal } from "./mux-scrollback-harness.ts";
import { defaultMarkdownTheme } from "./test-themes.ts";

afterEach(() => resetCapabilitiesCache());

// senpi#9149: a terminal has no base for a relative Markdown destination.
for (const Screen of [TuiMainScreen, TuiAltScreen]) {
	for (const hyperlinks of [true, false]) {
		it(`${Screen.name} keeps unresolved paths visible with OSC 8 ${hyperlinks ? "on" : "off"}`, async () => {
			setCapabilities({ images: null, trueColor: true, hyperlinks });
			const terminal = new LoggingVirtualTerminal(24, 12);
			const tui = new Screen(terminal);
			const source = [
				"[doc](README.md)",
				"[parent](../doc.md)",
				"[jump](#heading)",
				"[site](//example.org)",
				"[drive](C:/doc.md)",
				"[README.md](README.md)",
				"[overview and implementation](file:///repo/doc.md)",
				"[edit](vscode:docs)",
			].join("\n");
			tui.addChild(new Markdown(source, 0, 0, defaultMarkdownTheme));
			try {
				tui.start();
				tui.renderNow();
				const rows = await terminal.flushAndGetViewport();
				const targets = Array.from(terminal.getWrites().matchAll(/\x1b\]8;;([^\x07\x1b]+)/g), (match) => match[1]);
				assert.deepEqual(targets, hyperlinks ? ["file:///repo/doc.md", "file:///repo/doc.md", "vscode:docs"] : []);
				assert.deepEqual(rows.map((row) => row.trimEnd()).filter(Boolean), [
					"doc (README.md)",
					"parent (../doc.md)",
					"jump (#heading)",
					"site (//example.org)",
					"drive (C:/doc.md)",
					"README.md",
					"overview and",
					"implementation",
					...(hyperlinks ? ["edit"] : ["(file:///repo/doc.md)", "edit (vscode:docs)"]),
				]);
			} finally {
				tui.stop({ preserveScreen: true });
			}
		});
	}
}

it("copies the reference syntax from a wrapped unresolved destination, not its definition", async () => {
	setCapabilities({ images: null, trueColor: true, hyperlinks: true });
	const terminal = new FrameTerminal(12, 6);
	const copied: string[] = [];
	const tui = new TuiAltScreen(terminal, undefined, undefined, {
		copySelection: async (text) => {
			copied.push(text);
			return true;
		},
	});
	tui.addChild(new Markdown("[**guide**][docs] after\n\n[docs]: README.md", 0, 0, defaultMarkdownTheme));
	try {
		await terminal.frame(() => tui.start());
		assert.equal(terminal.getViewport()[1]?.trimEnd(), "(README.md)");
		await terminal.frame(() => {
			terminal.sendInput("\x1b[<0;2;2M");
			terminal.sendInput("\x1b[<32;10;2M");
			terminal.sendInput("\x1b[<0;10;2m");
		});
		assert.deepEqual(copied, ["[**guide**][docs]"]);
	} finally {
		tui.stop({ preserveScreen: true });
	}
});
