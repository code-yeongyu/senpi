import { Image } from "../../src/components/image.ts";
import { ProcessTerminal } from "../../src/terminal.ts";
import { TuiMainScreen } from "../../src/tui-main-screen.ts";

// Two 40x80 PNGs, each with four distinct 20-pixel horizontal bands.
const first =
	"iVBORw0KGgoAAAANSUhEUgAAACgAAABQCAIAAADk7aCWAAAARUlEQVR42u3QwQ0AMAwCMUbv5skWzQOf+FsiMzlZwGAwGAwGg4tgX4PBYDAYDAb/2E1gMBgMBoPBTfA7CgwGg8FgMLgIXpl1e6cEa+lfAAAAAElFTkSuQmCC";
const second =
	"iVBORw0KGgoAAAANSUhEUgAAACgAAABQCAIAAADk7aCWAAAASElEQVR4nO3PsREAMAwCMe+/dOIpTIGO73XMm4mUUcFgMBgMBoMzcOFlMBgMBoPB4Hu48DIYDAaDwWDwdbtIYDAYDAaDwUXwB/UkkUJucsB2AAAAAElFTkSuQmCC";
const terminal = new ProcessTerminal();
const ui = new TuiMainScreen(terminal);
const lines = (...rows: string[]) => ({ render: () => rows, invalidate() {} });
ui.addChild(lines("top \x1b[48;2;25;100;50m \x1b[0m"));
for (const [bands, imageId] of [
	[first, 0x01020304],
	[second, 0x02030405],
] as const) {
	ui.addChild(
		new Image(
			bands,
			"image/png",
			{ fallbackColor: (text) => text },
			{ imageId, maxWidthCells: 4, maxHeightCells: 4 },
		),
	);
}
// In a 10-row viewport the final picture starts one row above the top edge.
ui.addChild(lines("bottom", "1", "2", "3", "4", "5", "6"));
function paint(phase: number): void {
	ui.renderNow();
	terminal.write(`\x1b7\x1b[4;19H\x1b[48;2;25;100;${phase}m \x1b[0m\x1b8`);
}
let panel: { hide(): void } | undefined;
ui.addInputListener((key) => {
	if (key === "o") {
		panel = ui.showOverlay(lines("PANEL"), { row: 1, col: 2, width: 8 });
		paint(150);
	} else if (key === "c") {
		panel?.hide();
		paint(200);
	} else return undefined;
	return { consume: true };
});
ui.start();
paint(100);
