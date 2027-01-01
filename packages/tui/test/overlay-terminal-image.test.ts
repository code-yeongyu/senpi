import assert from "node:assert/strict";
import { afterEach, describe, it, type TestContext } from "node:test";
import {
	encodeITerm2,
	encodeKitty,
	registerKittyImageMetadata,
	renderImage,
	resetCapabilitiesCache,
	setCapabilities,
	wrapTmuxPassthrough,
} from "../src/terminal-image.ts";
import { TuiAltScreen } from "../src/tui-alt-screen.ts";
import { TuiMainScreen } from "../src/tui-main-screen.ts";
import {
	countOccurrences,
	FRAME_BEGIN,
	FRAME_END,
	LoggingVirtualTerminal,
	ROW_CLEAR,
	withEnv,
} from "./mux-scrollback-harness.ts";

const lines = (...rows: string[]) => ({ render: () => rows, invalidate() {} });
const panel = lines("PANEL");
const kitty = { images: "kitty", trueColor: true, hyperlinks: true } as const;
const id = 92031;
// A fullscreen placement by id asks the terminal to answer when the image is gone (q=1).
const placement = `\x1b_Ga=p,q=1,C=1,c=4,r=4,i=${id}\x1b\\`;

afterEach(resetCapabilitiesCache);

for (const Screen of [TuiMainScreen, TuiAltScreen]) {
	describe(`${Screen.name} overlay occlusion (#9203)`, () => {
		function start(t: TestContext, content: string[]) {
			const terminal = new LoggingVirtualTerminal(20, 6);
			const ui = new Screen(terminal);
			if (ui instanceof TuiAltScreen) ui.setLayoutRoot(lines(...content));
			else ui.addChild(lines(...content));
			ui.start();
			t.after(() => ui.stop());
			ui.renderNow();
			const initial = terminal.getWrites();
			async function paint() {
				terminal.clearWrites();
				ui.renderNow();
				await terminal.flush();
				const frame = terminal.getWrites();
				assert.equal(countOccurrences(frame, FRAME_BEGIN), 1, JSON.stringify(frame));
				assert.equal(countOccurrences(frame, FRAME_END), 1);
				return frame;
			}
			return { terminal, ui, initial, paint };
		}

		for (const row of [1, 3]) {
			it(`removes the whole placement behind row ${row} and restores it after clears`, async (t) => {
				await withEnv({ TERM_PROGRAM: "WezTerm" }, async () => {
					setCapabilities(kitty);
					registerKittyImageMetadata({ imageId: id, columns: 4, rows: 4, widthPx: 40, heightPx: 80 });
					const image = encodeKitty("AAAA", { columns: 4, rows: 4, imageId: id, moveCursor: false });
					const { terminal, ui, initial, paint } = start(t, ["top", image, "", "", "", "bottom"]);
					assert.ok(initial.includes(image));
					const overlay = ui.showOverlay(panel, { row, col: 2, width: 8 });
					const frame = await paint();
					assert.equal(terminal.getViewport()[row].trimEnd(), "  PANEL");
					const deletion = ui.mode === "fullscreen" ? "d=a,q=2" : `d=I,i=${id},q=2`;
					assert.ok(frame.includes(`\x1b_Ga=d,${deletion}\x1b\\`));
					assert.doesNotMatch(frame, /\x1b_Ga=[Tp]/);
					overlay.hide();
					const restored = await paint();
					const command = ui.mode === "fullscreen" ? placement : image;
					assert.ok(restored.indexOf(command) > restored.lastIndexOf(ROW_CLEAR), JSON.stringify(restored));
					assert.deepEqual(terminal.getViewport(), ["top", "", "", "", "", "bottom"]);
				});
			});
		}

		it("paints a panel beside a Kitty anchor and keeps exactly one placement until covered", async (t) => {
			setCapabilities(kitty);
			registerKittyImageMetadata({ imageId: id, columns: 4, rows: 4, widthPx: 40, heightPx: 80 });
			const image = encodeKitty("AAAA", { columns: 4, rows: 4, imageId: id, moveCursor: false });
			const { ui, terminal, paint } = start(t, ["top", image, "", "", "", "bottom"]);
			const command = ui.mode === "fullscreen" ? placement : image;
			ui.showOverlay(panel, { row: 1, col: 5, width: 5 });
			const beside = await paint();
			assert.equal(terminal.getViewport()[1].trimEnd(), "     PANEL");
			assert.equal(countOccurrences(beside, `\x1b[1G${command}`), 1);
			assert.equal(beside.match(/\x1b_Ga=[Tp]/g)?.length, 1);
			const front = ui.showOverlay(lines("TOP"), { row: 3, col: 3, width: 3 });
			assert.doesNotMatch(await paint(), /\x1b_Ga=[Tp]/);
			assert.equal(terminal.getViewport()[1].trimEnd(), "     PANEL");
			assert.equal(terminal.getViewport()[3].trimEnd(), "   TOP");
			front.hide();
			assert.equal(countOccurrences(await paint(), command), 1);
			assert.equal(terminal.getViewport()[1].trimEnd(), "     PANEL");
		});

		it("keeps the display column of an image after replacing its wide prefix", async (t) => {
			setCapabilities(kitty);
			const image = encodeKitty("AAAA", { columns: 4, rows: 2, imageId: 92035, moveCursor: false });
			const { ui, terminal, paint } = start(t, ["top", `界${image}`, "", "", "", "bottom"]);
			ui.showOverlay(lines("HI"), { row: 1, col: 0, width: 2 });
			ui.showOverlay(panel, { row: 1, col: 6, width: 5 });
			const frame = await paint();
			assert.equal(countOccurrences(frame, `\x1b[3G${image}`), 1);
			assert.equal(countOccurrences(frame, image), 1);
			assert.equal(terminal.getViewport()[1].trimEnd(), "HI    PANEL");
		});

		it("retains an adjacent placement but hides it when a higher overlay reaches its last column", async (t) => {
			setCapabilities(kitty);
			const image = encodeKitty("AAAA", { columns: 4, rows: 3, imageId: 92032, moveCursor: false });
			const { ui, terminal, paint } = start(t, ["", "", "", "", "", ""]);
			ui.showOverlay(lines(`界${image}`, "", ""), { row: 1, col: 1, width: 9 });
			ui.showOverlay(panel, { row: 3, col: 7, width: 5 });
			const beside = await paint();
			assert.ok(beside.includes(image));
			assert.equal(terminal.getViewport()[3].trimEnd(), "       PANEL");
			const front = ui.showOverlay(lines("TOP"), { row: 3, col: 6, width: 3 });
			assert.doesNotMatch(await paint(), /\x1b_Ga=[Tp]/);
			assert.equal(terminal.getViewport()[1].trimEnd(), " 界");
			assert.equal(terminal.getViewport()[3].trimEnd(), "      TOPNEL");
			front.hide();
			assert.ok((await paint()).includes(image));
		});

		it("uses registered geometry for omitted bounds and only hides intersecting rows", async (t) => {
			setCapabilities(kitty);
			const imageId = 92034;
			registerKittyImageMetadata({ imageId, columns: 4, rows: 3, widthPx: 40, heightPx: 60 });
			const image = encodeKitty("AAAA", { imageId, moveCursor: false });
			const { ui, terminal, paint } = start(t, ["top", image, "", "", "", "bottom"]);
			ui.showOverlay(panel, { row: 4, col: 2, width: 5 });
			assert.doesNotMatch(await paint(), /\x1b_Ga=d/);
			assert.equal(terminal.getViewport()[4].trimEnd(), "  PANEL");
			ui.showOverlay(panel, { row: 3, col: 3, width: 5 });
			const frame = await paint();
			assert.match(frame, /\x1b_Ga=d/);
			assert.doesNotMatch(frame, /\x1b_Ga=[Tp]/);
			assert.equal(terminal.getViewport()[3].trimEnd(), "   PANEL");
		});

		it("drops every wrapped Kitty chunk and restores a complete passthrough command", async (t) => {
			setCapabilities({ ...kitty, tmuxPassthrough: true });
			registerKittyImageMetadata({ imageId: id, columns: 4, rows: 4, widthPx: 40, heightPx: 80 });
			const image = encodeKitty("B".repeat(9000), { columns: 4, rows: 4, imageId: id, moveCursor: false });
			const { ui, initial, paint } = start(t, ["top", image, "", "", "", "bottom"]);
			assert.ok(initial.includes(image));
			const overlay = ui.showOverlay(panel, { row: 2, col: 0, width: 5 });
			const frame = await paint();
			const deletion = ui.mode === "fullscreen" ? "d=a,q=2" : `d=I,i=${id},q=2`;
			const wrapped = wrapTmuxPassthrough(`\x1b_Ga=d,${deletion}\x1b\\`);
			assert.ok(frame.includes(wrapped));
			assert.doesNotMatch(frame.replace(wrapped, ""), /\x1bPtmux;|\x1b_G|\x1b\\|BBBB/);
			overlay.hide();
			const restored = await paint();
			assert.ok(restored.includes(ui.mode === "fullscreen" ? wrapTmuxPassthrough(placement) : image));
			assert.equal(countOccurrences(restored, "\x1bPtmux;"), ui.mode === "fullscreen" ? 2 : 3);
		});

		it("masks only covered virtual placeholder cells, keeping the transfer for the rest", async (t) => {
			setCapabilities({ ...kitty, tmuxPassthrough: true, kittyUnicodePlaceholders: true });
			const image = renderImage("AAAA", { widthPx: 36, heightPx: 36 }, { maxWidthCells: 4, imageId: 92033 });
			assert.ok(image?.lines);
			const { ui, paint } = start(t, [...image.lines, "", "", "", ""]);
			ui.showOverlay(panel, { row: 0, col: 2, width: 5 });
			const frame = await paint();
			assert.equal(countOccurrences(frame, image.sequence), 1);
			assert.ok(frame.includes("PANEL"));
			assert.equal(countOccurrences(frame, "\u{10eeee}"), ui.mode === "fullscreen" ? 6 : 2);
		});

		for (const wrapped of [false, true]) {
			it(`paints a panel beside an iTerm2 command on its anchor row (tmux: ${wrapped})`, async (t) => {
				setCapabilities({ ...kitty, images: "iterm2", tmuxPassthrough: wrapped });
				const osc = encodeITerm2("AAAA", { width: 4, height: "auto" });
				const image = wrapped ? wrapTmuxPassthrough(osc) : osc;
				const { ui, terminal, paint } = start(t, ["top", image, "", "", "", "bottom"]);
				ui.showOverlay(panel, { row: 1, col: 5, width: 5 });
				const frame = await paint();
				assert.equal(countOccurrences(frame, `\x1b[1G${image}`), 1);
				assert.equal(terminal.getViewport()[1].trimEnd(), "     PANEL");
			});

			it(`removes the iTerm2 cursor-up and OSC on first-row overlap (tmux: ${wrapped})`, async (t) => {
				setCapabilities({ ...kitty, images: "iterm2", tmuxPassthrough: wrapped });
				const osc = encodeITerm2("AAAA", { width: "50%", height: "auto" });
				const image = `\x1b[2A${wrapped ? wrapTmuxPassthrough(osc) : osc}`;
				const { ui, initial, paint } = start(t, ["top", "", "", image, "", "bottom"]);
				assert.ok(initial.includes(image));
				const overlay = ui.showOverlay(panel, { row: 1, col: 5, width: 5 });
				const frame = await paint();
				assert.ok(frame.includes("PANEL"));
				assert.doesNotMatch(frame, /\x1b\]1337;File=|\x1b\[2A|\x1bPtmux;/);
				overlay.hide();
				assert.ok((await paint()).includes(image));
			});
		}
	});
}
