import assert from "node:assert/strict";
import { afterEach, it } from "node:test";
import { Image } from "../src/components/image.ts";
import { resetCapabilitiesCache, setCapabilityOverrides } from "../src/terminal-image.ts";
import { TuiAltScreen } from "../src/tui-alt-screen.ts";
import { TuiMainScreen } from "../src/tui-main-screen.ts";
import { countOccurrences, LoggingVirtualTerminal, withEnv } from "./mux-scrollback-harness.ts";

const env = {
	TERM: "xterm-kitty",
	KITTY_WINDOW_ID: "1",
	TERM_PROGRAM: undefined,
	TERM_PROGRAM_VERSION: undefined,
	PI_IMAGE_PROTOCOL: undefined,
};
const image = () =>
	new Image(
		"AAAA",
		"image/png",
		{ fallbackColor: (text) => text },
		{ imageId: 128, maxWidthCells: 4, maxHeightCells: 4 },
		{ widthPx: 40, heightPx: 80 },
	);
afterEach(resetCapabilitiesCache);

// senpi#9211: physical deletion also erases earlier placements from native scrollback.
it("changes the placement of a cached image only while the regular screen owns the terminal", async () => {
	await withEnv(env, async () => {
		const picture = image();
		assert.match(picture.render(20)[0], /,C=1,/);
		const terminal = new LoggingVirtualTerminal(20, 6);
		const main = new TuiMainScreen(terminal);
		main.addChild(picture);
		main.start();
		try {
			main.renderNow();
			assert.match(terminal.getWrites(), /,U=1,c=4,r=4,i=128;/);
			assert.equal(countOccurrences(terminal.getWrites(), "\u{10eeee}"), 16);
			terminal.clearWrites();
			main.showOverlay({ render: () => ["PANEL"], invalidate() {} }, { row: 0, col: 2, width: 8 });
			main.renderNow();
			await terminal.flush();
			assert.ok(terminal.getViewport()[0].includes("PANEL"));
			assert.doesNotMatch(terminal.getWrites(), /\x1b_Ga=d/);
		} finally {
			main.stop();
		}
		terminal.clearWrites();
		const alt = new TuiAltScreen(terminal);
		alt.setLayoutRoot(picture);
		alt.start();
		try {
			assert.match(terminal.getWrites(), /,C=1,/);
			assert.doesNotMatch(terminal.getWrites(), /\u{10eeee}/u);
		} finally {
			alt.stop();
		}
		terminal.clearWrites();
		main.start();
		try {
			main.renderNow();
			assert.match(terminal.getWrites(), /,U=1,c=4,r=4,i=128;/);
		} finally {
			main.stop();
		}
	});
});

it("honors a live image opt-out without deleting virtual placements from history", async () => {
	await withEnv(env, async () => {
		const terminal = new LoggingVirtualTerminal(20, 6);
		const main = new TuiMainScreen(terminal);
		main.addChild(image());
		main.start();
		try {
			main.renderNow();
			terminal.clearWrites();
			setCapabilityOverrides({ images: null });
			main.renderNow();
			await terminal.flush();
			assert.ok(terminal.getViewport()[0].startsWith("[Image:"));
			assert.doesNotMatch(terminal.getWrites(), /\x1b_G/);
		} finally {
			setCapabilityOverrides({});
			main.stop();
		}
	});
});

for (const [name, overrides] of Object.entries({
	"old Kitty": { TERM_PROGRAM: "kitty", TERM_PROGRAM_VERSION: "0.27.1" },
	WezTerm: { TERM_PROGRAM: "WezTerm", KITTY_WINDOW_ID: undefined, TERM: "xterm-256color" },
	"herdr with an explicit graphics override": { TERM_PROGRAM: "herdr", PI_IMAGE_PROTOCOL: "kitty" },
})) {
	it(`preserves direct placement in ${name}`, async () => {
		await withEnv({ ...env, ...overrides }, async () => {
			const terminal = new LoggingVirtualTerminal(20, 6);
			const main = new TuiMainScreen(terminal);
			main.addChild(image());
			main.start();
			try {
				main.renderNow();
				assert.match(terminal.getWrites(), /,C=1,c=4,r=4,i=128;/);
			} finally {
				main.stop();
			}
		});
	});
}
