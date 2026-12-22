import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { Image } from "../src/components/image.ts";
import { Text } from "../src/components/text.ts";
import { resetCapabilitiesCache, setCapabilities } from "../src/terminal-image.ts";
import { TuiMainScreen } from "../src/tui-main-screen.ts";
import { assertFrameBalanced, LoggingVirtualTerminal, nonMuxOptions } from "./mux-scrollback-harness.ts";

function makeUniquePngBase64(seed: number, payloadBytes = 32_768): string {
	const header = Buffer.from(
		"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a9xkAAAAASUVORK5CYII=",
		"base64",
	);
	const buf = Buffer.alloc(header.length + payloadBytes, (seed & 0x7f) + 32);
	header.copy(buf, 0);
	buf.writeUInt32BE(seed >>> 0, header.length);
	return buf.toString("base64");
}

afterEach(() => resetCapabilitiesCache());

describe("senpi#8496 Kitty image reuse and missing-image recovery during scrollback replay", () => {
	it("reuses uploaded Kitty images with q=1 error reporting and retransmits on ENOENT without looping", () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		const terminal = new LoggingVirtualTerminal(80, 10);
		const tui = new TuiMainScreen(terminal, nonMuxOptions());
		const leakedInputs: string[] = [];
		tui.addInputListener((data) => {
			leakedInputs.push(data);
			return undefined;
		});

		const header = new Text("turn 0", 0, 0);
		tui.addChild(header);
		const images: Image[] = [];
		for (let i = 0; i < 8; i++) {
			const img = new Image(
				makeUniquePngBase64(100 + i),
				"image/png",
				{ fallbackColor: (t) => t },
				{ maxWidthCells: 10, imageId: 500 + i },
			);
			images.push(img);
			tui.addChild(img);
		}
		tui.addChild(new Text("prompt", 0, 0));

		try {
			tui.start();
			tui.renderNow();
			const initialWrites = terminal.getWrites();
			const initialBytes = Buffer.byteLength(initialWrites, "utf8");
			for (let i = 0; i < 8; i++) {
				assert.ok(initialWrites.includes("\x1b_Ga=T,"), "initial render must transmit Kitty images");
				assert.match(
					initialWrites,
					new RegExp(`,i=${500 + i}(?:,|;)`),
					`initial render must upload image ${500 + i}`,
				);
			}

			terminal.clearWrites();
			const removed = images[0];
			assert.ok(removed);
			tui.removeChild(removed);
			header.setText("turn 0 updated");
			tui.renderNow();

			const replayWrites = terminal.getWrites();
			const replayBytes = Buffer.byteLength(replayWrites, "utf8");
			assertFrameBalanced(replayWrites);

			assert.ok(
				replayWrites.includes("\x1b_Ga=d,d=I,i=500,q=2\x1b\\"),
				"removed image must be deleted with d=I to free terminal memory",
			);

			for (let i = 1; i < 8; i++) {
				const id = 500 + i;
				assert.ok(
					replayWrites.includes(`\x1b_Ga=d,d=i,i=${id},q=2\x1b\\`),
					`retained image ${id} must delete placement only (d=i)`,
				);
				assert.equal(
					replayWrites.includes(`\x1b_Ga=d,d=I,i=${id},q=2\x1b\\`),
					false,
					`retained image ${id} must not free uploaded data (d=I)`,
				);
				assert.match(
					replayWrites,
					new RegExp(`\\x1b_Ga=p,q=1,[^\\x1b]*i=${id}(?:,|\\x1b\\\\)`),
					`retained image ${id} must reuse uploaded data via a=p,q=1 so ENOENT surfaces`,
				);
				assert.equal(
					new RegExp(`\\x1b_Ga=T,[^;]*i=${id}(?:,|;)`).test(replayWrites),
					false,
					`retained image ${id} must not retransmit full a=T payload`,
				);
			}

			assert.ok(
				replayBytes < initialBytes * 0.05,
				`replay bytes (${replayBytes}) must be <5% of initial upload bytes (${initialBytes})`,
			);

			terminal.clearWrites();
			terminal.sendInput("\x1b_Gi=501;ENOENT:Image with id 501 not found\x1b\\");
			assert.deepEqual(leakedInputs, [], "Kitty ENOENT response must be consumed and not leak to input listeners");
			tui.renderNow();
			const recoveryWrites = terminal.getWrites();
			assertFrameBalanced(recoveryWrites);
			assert.match(
				recoveryWrites,
				/\x1b_Ga=T,[^;]*i=501(?:,|;)/,
				"missing image reported via ENOENT must be retransmitted with full a=T payload",
			);
			assert.match(
				recoveryWrites,
				/\x1b_Ga=p,q=1,[^\x1b]*i=502(?:,|\x1b\\)/,
				"intact sibling image 502 must remain placement-only during recovery",
			);

			terminal.clearWrites();
			header.setText("turn 0 updated again");
			tui.renderNow();
			terminal.clearWrites();
			terminal.sendInput("\x1b_Gi=501;ENOENT:Image with id 501 not found\x1b\\");
			tui.renderNow();
			assert.equal(
				terminal.getWrites(),
				"",
				"repeated ENOENT for the same generation must not trigger an infinite retransmit loop",
			);

			terminal.clearWrites();
			tui.renderNow(true);
			const forcedWrites = terminal.getWrites();
			assert.match(forcedWrites, /\x1b_Ga=T,[^;]*i=501(?:,|;)/, "forced redraw must retransmit after cache reset");
		} finally {
			tui.stop();
		}
	});

	it("disables placement-only reuse under tmux passthrough so silent reattach cannot leave holes", () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true, tmuxPassthrough: true });
		const terminal = new LoggingVirtualTerminal(80, 10);
		const tui = new TuiMainScreen(terminal, nonMuxOptions());
		const header = new Text("turn 0", 0, 0);
		const img = new Image(
			makeUniquePngBase64(201, 4096),
			"image/png",
			{ fallbackColor: (t) => t },
			{ maxWidthCells: 10, imageId: 701 },
		);
		tui.addChild(header);
		tui.addChild(img);
		tui.addChild(new Text("prompt", 0, 0));

		try {
			tui.start();
			tui.renderNow();
			terminal.clearWrites();
			header.setText("turn 0 after reattach");
			tui.renderNow();
			const writes = terminal.getWrites();
			assert.match(writes, /\x1b_Ga=T,[^;]*i=701(?:,|;)/, "tmux passthrough replay must transmit full a=T");
			assert.equal(writes.includes("\x1b_Ga=p,"), false, "tmux passthrough replay must not emit placement-only a=p");
		} finally {
			tui.stop();
		}
	});
});
