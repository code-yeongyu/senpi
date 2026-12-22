import assert from "node:assert/strict";
import { afterEach, it } from "node:test";
import { Image } from "../src/components/image.ts";
import { Text } from "../src/components/text.ts";
import { resetCapabilitiesCache, setCapabilities } from "../src/terminal-image.ts";
import { TuiAltScreen } from "../src/tui-alt-screen.ts";
import { TuiMainScreen } from "../src/tui-main-screen.ts";
import { LoggingVirtualTerminal } from "./mux-scrollback-harness.ts";

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a9xkAAAAASUVORK5CYII=";

afterEach(() => resetCapabilitiesCache());

// senpi#9204: Konsole reads Kitty IDs as signed 32-bit integers. Only generated IDs are restricted.
for (const Screen of [TuiMainScreen, TuiAltScreen]) {
	for (const { name, random, imageId, expected } of [
		{ name: "smallest generated", random: 0, expected: 1 },
		{ name: "largest generated", random: 1 - Number.EPSILON, expected: 2147483647 },
		{ name: "explicit unsigned", random: 0, imageId: 3000000000, expected: 3000000000 },
	]) {
		it(`${Screen.name} retains the ${name} Kitty ID when moving an image`, async () => {
			setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
			const terminal = new LoggingVirtualTerminal(24, 6);
			const tui = new Screen(terminal);
			const header = new Text("before", 0, 0);
			const image = new Image(png, "image/png", { fallbackColor: (text) => text }, { maxWidthCells: 2, imageId });
			tui.addChild(header);
			tui.addChild(image);
			try {
				const original = Math.random;
				try {
					Math.random = () => random;
					tui.start();
					tui.renderNow();
				} finally {
					Math.random = original;
				}
				const upload = /\x1b_Ga=T,[^;]*,i=(\d+);/.exec(terminal.getWrites());
				assert.equal(upload?.[1], String(expected));
				assert.equal(image.getImageId(), expected);

				terminal.clearWrites();
				header.setText("after\nmore");
				tui.renderNow();
				assert.equal((await terminal.flushAndGetViewport())[1]?.trimEnd(), "more");
				const moved = terminal.getWrites();
				if (tui.mode === "regular") {
					assert.ok(moved.includes(`\x1b_Ga=d,d=I,i=${expected},q=2\x1b\\`));
					assert.ok(moved.includes(`,i=${expected};${png}`));
				} else {
					assert.equal(/\x1b_Ga=p,[^\x1b]*,i=(\d+)\x1b\\/.exec(moved)?.[1], String(expected));
				}
			} finally {
				tui.stop({ preserveScreen: true });
			}
		});
	}
}
