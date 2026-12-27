import * as fs from "node:fs";
import { ProcessTerminal } from "../../src/terminal.ts";
import { TuiMainScreen } from "../../src/tui-main-screen.ts";

const ctrlFd = Number(process.argv[2]);
const writeCtrl = (line: string) => fs.writeSync(ctrlFd, `${line}\n`);

const terminal = new ProcessTerminal();
const tui = new TuiMainScreen(terminal, { muxDetector: () => false });

let lines = Array.from({ length: 80 }, (_, idx) => `init-${idx}-${"X".repeat(3000)}`);
let renderCount = 0;

tui.addChild({
	render: () => {
		renderCount += 1;
		return lines;
	},
	invalidate: () => {},
});

tui.start();
tui.setMaxRenderFps(120);

for (let attempt = 0; attempt < 20; attempt++) {
	lines = Array.from({ length: 80 }, (_, idx) => `fill-${attempt}-${idx}-${"A".repeat(3000)}`);
	tui.renderNow();
	if (terminal.isWriteBackpressured()) break;
}

const rendersBeforeBurst = renderCount;
writeCtrl(`BACKPRESSURED=${terminal.isWriteBackpressured() ? 1 : 0}`);

const drainPromise = terminal.isWriteBackpressured()
	? new Promise<void>((resolve) => {
			terminal.onWriteDrain(resolve);
		})
	: Promise.resolve();

for (let burst = 1; burst <= 60; burst++) {
	lines = [`FINAL_FRAME_${burst}`];
	tui.requestRender(false, "input");
}

setImmediate(() => {
	const rendersDuringBurst = renderCount - rendersBeforeBurst;
	writeCtrl(`FRAMES_WHILE_BACKPRESSURED=${rendersDuringBurst}`);
	void drainPromise.then(() => {
		setImmediate(() => {
			setImmediate(() => {
				writeCtrl("DRAINED");
				tui.stop();
				process.exit(0);
			});
		});
	});
});
