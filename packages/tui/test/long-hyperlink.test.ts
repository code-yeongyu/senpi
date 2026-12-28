import assert from "node:assert/strict";
import { afterEach, it } from "node:test";
import {
	hyperlink,
	Markdown,
	resetCapabilitiesCache,
	setCapabilities,
	TuiAltScreen,
	TuiMainScreen,
} from "../src/index.ts";
import { LoggingVirtualTerminal } from "./mux-scrollback-harness.ts";
import { defaultMarkdownTheme } from "./test-themes.ts";

afterEach(() => resetCapabilitiesCache());

const target = "https://example.com/".padEnd(8192, "a");

// senpi#9120: every wrapped row reopens its OSC 8 target.
it("keeps links through 8192 units and preserves the styled label above the limit", () => {
	const label = "\x1b[4mdocs\x1b[24m";
	assert.equal(hyperlink(label, target), `\x1b]8;;${target}\x1b\\${label}\x1b]8;;\x1b\\`);
	assert.equal(hyperlink(label, `${target}b`), label);
});

for (const Screen of [TuiMainScreen, TuiAltScreen]) {
	it(`${Screen.name} wraps an oversized bare URL without repeating its target`, async () => {
		setCapabilities({ images: null, trueColor: true, hyperlinks: true });
		const url = `${target}b`;
		const markdown = new Markdown(url, 0, 0, defaultMarkdownTheme);
		const terminal = new LoggingVirtualTerminal(80, 104);
		const tui = new Screen(terminal);
		tui.addChild(markdown);
		tui.start();
		try {
			tui.renderNow();
			assert.equal((await terminal.flushAndGetViewport()).join("").trimEnd(), url);
			const output = terminal.getWrites();
			assert.ok(!output.includes("\x1b]8;;https:"));
			assert.ok(output.length < 2 * url.length, `wrapped output grew to ${output.length} units`);
		} finally {
			tui.stop({ preserveScreen: true });
		}
	});
}
