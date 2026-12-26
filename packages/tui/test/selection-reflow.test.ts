import assert from "node:assert/strict";
import { it } from "node:test";
import { Markdown } from "../src/components/markdown.ts";
import { Text } from "../src/components/text.ts";
import { TuiAltScreen } from "../src/tui-alt-screen.ts";
import { defaultMarkdownTheme } from "./test-themes.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

const source = "alpha beta gamma\ndelta epsilon zeta";

function fixture(copyOnSelect = false) {
	const terminal = new VirtualTerminal(20, 6);
	const copied: string[] = [];
	const tui = new TuiAltScreen(terminal, undefined, undefined, {
		copyOnSelect,
		copySelection: async (text) => {
			copied.push(text);
			return true;
		},
	});
	function drag(start: string, end: string, release = true) {
		terminal.sendInput(`\x1b[<0;${start}M`);
		terminal.sendInput(`\x1b[<32;${end}M`);
		if (release) terminal.sendInput(`\x1b[<0;${end}m`);
		tui.renderNow();
	}
	async function frame(width = terminal.columns) {
		terminal.resize(width, 6);
		tui.renderNow();
		return terminal.flushAndGetViewport();
	}
	return { terminal, tui, copied, drag, frame };
}

for (const reversed of [false, true]) {
	it(`tracks a ${reversed ? "reverse" : "forward"} selection through repeated width changes`, async () => {
		const { tui, copied, drag, frame } = fixture();
		tui.addChild(new Text(source, 0, 0));
		try {
			tui.start();
			assert.match((await frame())[1], /^delta/);
			drag(reversed ? "5;2" : "1;2", reversed ? "1;2" : "5;2");
			for (const width of [20, 10, 20, 10]) {
				const index = (await frame(width)).findIndex((row) => row.startsWith("delta"));
				assert.ok(index >= 0);
				assert.match(tui.getScreenLines()[index], /\x1b\[7mdelta\x1b\[27m/);
			}
			assert.equal(await tui.copyActiveSelectionToClipboard(), true);
			assert.deepEqual(copied, ["delta"]);
		} finally {
			tui.stop();
		}
	});
}

it("keeps the selected graphemes offscreen through streaming prepends, appends and wrapping", async () => {
	const { tui, copied, drag, frame } = fixture();
	const content = "alpha beta gamma\n\x1b[1m中文e\u0301\x1b[0m epsilon";
	const text = new Text(content, 0, 0);
	tui.addChild(text);
	try {
		tui.start();
		await frame();
		drag("2;2", "5;2");
		text.setText(`above\n${content}`);
		await frame();
		assert.match(tui.getScreenLines()[2], /\x1b\[7m中文e\u0301/);
		assert.doesNotMatch(tui.getScreenLines()[1], /\x1b\[7m/);
		text.setText(`above\n${content}\n${"more\n".repeat(8)}`);
		assert.ok((await frame(10)).every((row) => !row.includes("中文")));
		assert.equal(await tui.copyActiveSelectionToClipboard(), true);
		assert.deepEqual(copied, ["中文e\u0301"]);
	} finally {
		tui.stop();
	}
});

it("preserves the release payload when reflow falls between a drag and auto-copy", async () => {
	const { tui, copied, drag, terminal, frame } = fixture(true);
	tui.addChild(new Text(source, 0, 0));
	try {
		tui.start();
		await frame();
		drag("1;2", "13;2", false);
		await frame(10);
		terminal.sendInput("\x1b[<0;13;2m");
		assert.deepEqual(copied, ["delta epsilon"]);
		assert.equal(await tui.copyActiveSelectionToClipboard(), true);
		assert.deepEqual(copied, ["delta epsilon", "delta epsilon"]);
	} finally {
		tui.stop();
	}
});

it("tracks the second cached Markdown message, not the same text in a different message", async () => {
	const { tui, copied, drag, frame } = fixture();
	const prefix = new Text("above", 0, 0);
	tui.addChild(prefix);
	for (let n = 0; n < 2; n++) tui.addChild(new Markdown("**same**", 1, 0, defaultMarkdownTheme));
	try {
		tui.start();
		await frame();
		drag("2;3", "5;3");
		prefix.setText("above\nfirst");
		await frame(12);
		assert.match(tui.getScreenLines()[3], /\x1b\[7msame\x1b\[27m/);
		assert.doesNotMatch(tui.getScreenLines()[2], /\x1b\[7m/);
		assert.equal(await tui.copyActiveSelectionToClipboard(), true);
		assert.deepEqual(copied, ["**same**"]);
	} finally {
		tui.stop();
	}
});

it("consumes a lost selection with visible feedback until a new gesture", async () => {
	const { tui, copied, drag, frame } = fixture();
	const text = new Text(source, 0, 0);
	tui.addChild(text);
	try {
		tui.start();
		await frame();
		drag("1;2", "5;2");
		tui.removeChild(text);
		tui.addChild(new Text(source, 0, 0));
		await frame(60);
		assert.equal(tui.hasActiveSelection(), true);
		assert.equal(await tui.copyActiveSelectionToClipboard(), false);
		assert.match((await frame()).join("\n"), /Original source unavailable/);
		assert.doesNotMatch(tui.getScreenLines()[1], /\x1b\[7m/);
		assert.deepEqual(copied, []);
		drag("7;2", "13;2");
		assert.equal(await tui.copyActiveSelectionToClipboard(), true);
		assert.deepEqual(copied, ["epsilon"]);
	} finally {
		tui.stop();
	}
});

it("keeps the original soft breaks and Markdown delimiters when widening a mixed selection", async () => {
	const { tui, copied, drag, frame } = fixture();
	tui.addChild(new Text("alpha beta gamma", 0, 0));
	tui.addChild(new Markdown("**tail**", 0, 0, defaultMarkdownTheme));
	try {
		tui.start();
		assert.deepEqual((await frame(10)).slice(0, 3), ["alpha beta", "gamma     ", "tail      "]);
		drag("4;3", "7;1");
		await frame(30);
		assert.match(tui.getScreenLines()[0], /\x1b\[7mbeta gamma/);
		assert.equal(await tui.copyActiveSelectionToClipboard(), true);
		assert.deepEqual(copied, ["beta\ngamma\n**tail**"]);
	} finally {
		tui.stop();
	}
});

it("rejects changed text inside two surviving endpoints", async () => {
	const { tui, copied, drag, frame } = fixture();
	const interior = new Text("first", 0, 0);
	tui.addChild(new Text("alpha", 0, 0));
	tui.addChild(interior);
	tui.addChild(new Text("omega", 0, 0));
	try {
		tui.start();
		await frame();
		drag("1;1", "5;3");
		interior.setText("other");
		await frame();
		assert.equal(tui.hasActiveSelection(), true);
		assert.equal(await tui.copyActiveSelectionToClipboard(), false);
		assert.deepEqual(copied, []);
	} finally {
		tui.stop();
	}
});

it("does not guess a replacement source for a custom renderer on resize", async () => {
	const { tui, copied, drag, frame } = fixture();
	tui.addChild({ render: (width) => (width < 20 ? ["new", "gamma", "delta"] : ["old", "delta"]), invalidate() {} });
	try {
		tui.start();
		await frame();
		drag("1;2", "5;2");
		await frame(10);
		assert.equal(tui.hasActiveSelection(), true);
		assert.equal(await tui.copyActiveSelectionToClipboard(), false);
		assert.deepEqual(copied, []);
	} finally {
		tui.stop();
	}
});

it("extends a reverse drag from the same anchored grapheme after a rewrap", async () => {
	const { terminal, tui, copied, drag, frame } = fixture(true);
	tui.addChild(new Text(source, 0, 0));
	try {
		tui.start();
		await frame();
		drag("5;2", "1;2", false);
		await frame(10);
		terminal.sendInput("\x1b[<32;1;2M");
		terminal.sendInput("\x1b[<0;1;2m");
		assert.deepEqual(copied, ["gamma\ndelta"]);
	} finally {
		tui.stop();
	}
});
