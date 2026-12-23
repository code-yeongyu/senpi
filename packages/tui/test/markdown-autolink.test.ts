import assert from "node:assert/strict";
import { afterEach, beforeEach, it } from "node:test";
import { Markdown } from "../src/components/markdown.ts";
import { resetCapabilitiesCache, setCapabilities } from "../src/terminal-image.ts";
import { TuiAltScreen } from "../src/tui-alt-screen.ts";
import { TuiMainScreen } from "../src/tui-main-screen.ts";
import { FrameTerminal } from "./frame-terminal.ts";
import { defaultMarkdownTheme } from "./test-themes.ts";

beforeEach(() => setCapabilities({ hyperlinks: true, images: null, trueColor: true }));
afterEach(() => resetCapabilitiesCache());

function render(source: string): string {
	return new Markdown(source, 0, 0, defaultMarkdownTheme)
		.render(160)
		.join("")
		.replace(/\x1b\[[0-9;]*m/g, "")
		.trimEnd();
}

function link(href: string, label = href): string {
	return `\x1b]8;;${href}\x1b\\${label}\x1b]8;;\x1b\\`;
}

it("closes OSC 8 before CJK punctuation and leaves the following prose intact", () => {
	for (const punctuation of "。，；：！？、“”‘’（）【】《》「」『』…\u2014·・〈〉［］｛｝．｡｢｣､･") {
		const suffix = `${punctuation}后面的中文`;
		for (const url of ["https://example.com", "https://example.com/中文?q=搜索#片段"]) {
			assert.equal(render(url + suffix), link(url) + suffix);
		}
	}
});

it("keeps ASCII punctuation outside a www link before a CJK separator, with or without OSC 8", () => {
	const source = "www.example.com.，中文";
	assert.equal(render(source), `${link("http://www.example.com", "www.example.com")}.，中文`);
	setCapabilities({ hyperlinks: false, images: null, trueColor: true });
	assert.equal(render(source), "www.example.com (http://www.example.com).，中文");
});

it("preserves CJK letters in bare URLs and punctuation in explicit and angle links", () => {
	const path = "https://example.com/テストー한글";
	assert.equal(render(path), link(path));
	const url = `${path}，路径·テスト・한글…\u2014。`;
	assert.equal(render(`[文档](${url})`), link(url, "文档"));
	assert.equal(render(`<${url}>`), link(url));
});

for (const mode of ["regular", "fullscreen"]) {
	it(`${mode} renders Markdown after a bare URL at its original source offsets`, async () => {
		const terminal = new FrameTerminal(40, 6);
		const copied: string[] = [];
		const tui =
			mode === "regular"
				? new TuiMainScreen(terminal, false)
				: new TuiAltScreen(terminal, undefined, undefined, {
						copySelection: async (text) => {
							copied.push(text);
							return true;
						},
					});
		tui.addChild(new Markdown("https://example.com。**后文**", 0, 0, defaultMarkdownTheme));
		try {
			await terminal.frame(() => tui.start());
			assert.equal(terminal.getViewport()[0]?.trimEnd(), "https://example.com。后文");
			if (mode === "fullscreen") {
				await terminal.frame(() => {
					terminal.sendInput("\x1b[<0;22;1M");
					terminal.sendInput("\x1b[<32;25;1M");
					terminal.sendInput("\x1b[<0;25;1m");
				});
				assert.deepEqual(copied, ["**后文**"]);
			}
		} finally {
			tui.stop({ preserveScreen: true });
		}
	});
}
