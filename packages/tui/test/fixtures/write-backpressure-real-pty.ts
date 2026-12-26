import * as fs from "node:fs";
import { Editor } from "../../src/components/editor.ts";
import { ProcessTerminal } from "../../src/terminal.ts";
import { TuiMainScreen } from "../../src/tui-main-screen.ts";
import { defaultEditorTheme } from "../test-themes.ts";

const ctrlFd = Number(process.argv[2]);
const scenario = process.argv[3] ?? "typing-and-drain";
const writeCtrl = (line: string) => fs.writeSync(ctrlFd, `${line}\n`);

const terminal = new ProcessTerminal();
const tui = new TuiMainScreen(terminal, { muxDetector: () => false });

let streamLines = Array.from({ length: 60 }, (_, idx) => `seed-${idx}-${"X".repeat(2500)}`);
let renderCount = 0;

tui.addChild({
	render: () => {
		renderCount += 1;
		return streamLines;
	},
	invalidate: () => {},
});

const editor = new Editor(tui, defaultEditorTheme);
tui.addChild(editor);
tui.setFocus(editor);

tui.start();
tui.setMaxRenderFps(120);

for (let attempt = 0; attempt < 40; attempt++) {
	streamLines = Array.from({ length: 60 }, (_, idx) => `fill-${attempt}-${idx}-${"A".repeat(2500)}`);
	tui.renderNow();
	if (terminal.isWriteBackpressured()) break;
}

const writableAtBlock = process.stdout.writableLength;
writeCtrl(`BLOCKED=${terminal.isWriteBackpressured() ? 1 : 0} WRITABLE_AT_BLOCK=${writableAtBlock}`);

if (scenario === "typing-and-drain") {
	const typedTarget = "hello";
	const waitTyped = new Promise<number>((resolve) => {
		const startedAt = performance.now();
		editor.onChange = (text) => {
			if (text === typedTarget) resolve(Math.round(performance.now() - startedAt));
		};
	});
	const drainPromise = terminal.isWriteBackpressured()
		? new Promise<void>((resolve) => {
				terminal.onWriteDrain(resolve);
			})
		: Promise.resolve();

	const rendersAtBlock = renderCount;
	for (let i = 1; i <= 50; i++) {
		streamLines = [`STREAM_LATEST_${i}`];
		tui.requestRender();
	}

	writeCtrl("READY_FOR_KEYS");
	const echoMs = await waitTyped;
	const rendersWhileBlocked = renderCount - rendersAtBlock;
	writeCtrl(`TYPED_OK echoMs=${echoMs} RENDERS_WHILE_BLOCKED=${rendersWhileBlocked} TEXT=${editor.getText()}`);

	await drainPromise;
	setImmediate(() => {
		setImmediate(() => {
			writeCtrl("DRAIN_DONE");
			tui.stop();
			// An exit drops what stdout still has queued, the newest frame included (senpi#9545).
			process.stdout.write("", () => process.exit(0));
		});
	});
} else if (scenario === "exit-while-blocked") {
	streamLines = ["FINAL_EXIT_FRAME_TOKEN"];
	tui.requestRender();
	setImmediate(async () => {
		tui.stop();
		writeCtrl("EXIT_STOP_DONE");
		await terminal.waitForLastWrite(1500);
		process.exit(0);
	});
} else if (scenario === "closed-while-waiting") {
	// The hangup of the closed terminal is not what is tested; the write error that follows it is.
	process.on("SIGHUP", () => {});
	setImmediate(async () => {
		tui.stop();
		writeCtrl("EXIT_STOP_DONE");
		writeCtrl(`LAST_WRITE=${await terminal.waitForLastWrite(5_000)}`);
		process.exit(0);
	});
} else if (scenario === "never-drain") {
	const rendersBefore = renderCount;
	const writableBefore = process.stdout.writableLength;
	for (let i = 1; i <= 500; i++) {
		streamLines = [`NEVER_DRAIN_${i}_${"Z".repeat(4000)}`];
		tui.requestRender();
	}
	setImmediate(async () => {
		const rendersDelta = renderCount - rendersBefore;
		const writableDelta = process.stdout.writableLength - writableBefore;
		const drained = await terminal.waitForWriteDrain(150);
		writeCtrl(`NEVER_DRAIN_STATS rendersDelta=${rendersDelta} writableDelta=${writableDelta} drained=${drained}`);
		tui.stop();
		writeCtrl(`LAST_WRITE=${await terminal.waitForLastWrite(150)}`);
		writeCtrl("NEVER_DRAIN_EXIT_OK");
		process.exit(0);
	});
}
