import { execFile } from "node:child_process";
import { stripTerminalSequences } from "./utils.ts";

export interface TmuxReflow {
	width: number;
	height: number;
	cursorRow: number;
	rows: string[];
}

/** Join only tmux soft wraps, from the visible top through the real cursor. Never request history. */
export function readTmuxReflow(pane: string): Promise<TmuxReflow | undefined> {
	const args = [
		"display-message",
		"-p",
		"-t",
		pane,
		"#{pane_width} #{pane_height} #{cursor_y}",
		";",
		"capture-pane",
		"-p",
		"-J",
		"-t",
		pane,
		"-E",
		"#{cursor_y}",
	];
	return new Promise((resolve) => {
		execFile("tmux", args, { timeout: 150, encoding: "utf8" }, (error, output) => {
			if (error || !output.endsWith("\n")) return resolve(undefined);
			const [header, ...rows] = output.slice(0, -1).split("\n");
			if (!/^\d+ \d+ \d+$/.test(header)) return resolve(undefined);
			const [width, height, cursorRow] = header.split(" ").map(Number);
			if (cursorRow >= height || rows.length === 0 || rows.length > cursorRow + 1) return resolve(undefined);
			resolve({ width, height, cursorRow, rows });
		});
	});
}

function text(row: string): string {
	return stripTerminalSequences(row).trimEnd();
}

/** The cursor identifies the old hard row. Walk back only through rows still on the pane. */
export function liveStart(
	snapshot: TmuxReflow,
	previous: string[],
	cursor: number,
	floor: number,
	next: string[],
): number | undefined {
	let start = cursor + 1;
	for (let row = snapshot.rows.length - 1; row >= 0 && start > floor; row--) {
		const old = previous[start - 1];
		if (old === undefined || text(old) !== snapshot.rows[row].trimEnd()) return undefined;
		start--;
	}
	// Compare whole hard rows first. If a committed paragraph rewrapped, consume its text on
	// both sides until a shared row boundary, without constructing a second transcript.
	let target = 0;
	for (let i = 0; i < start; i++) {
		if (target >= next.length) return undefined;
		if (previous[i] === next[target]) {
			target++;
			continue;
		}
		let old = text(previous[i]);
		let current = text(next[target++]);
		while (old !== current) {
			if (current.startsWith(old) && i + 1 < start) {
				current = current.slice(old.length).trimStart();
				old = text(previous[++i]).trimStart();
			} else if (old.startsWith(current) && target < next.length) {
				old = old.slice(current.length).trimStart();
				current = text(next[target++]).trimStart();
			} else return undefined;
		}
	}
	return target;
}
