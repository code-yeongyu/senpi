// senpi#9137, tmux 3.4. Run from packages/tui with Node and Bun on PATH:
// node --test --import tsx --import ./test/setup-multiplexer-env.mjs test/tmux-resize-history.ts
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { countOccurrences, FRAME_BEGIN, FRAME_END, SCREEN_CLEAR, SCROLLBACK_CLEAR } from "./mux-scrollback-harness.ts";

const cases = [
	{ paragraph: "short", history: 10 },
	{ paragraph: "12345678 23456789 34567890 45678901", history: 12 },
	{ paragraph: "one two three four five six seven eight nine ten", history: 13 },
];
const labels = Array.from({ length: 12 }, (_, i) => `HIST-${String(i).padStart(2, "0")}`);
const widths = [30, 15, 60, 30];

for (const [name, runtime] of Object.entries({ node: [process.execPath, "--import", "tsx"], bun: ["bun"] })) {
	for (const { paragraph, history } of cases) {
		it(`${name} preserves the transcript through a resize with ${history} native history rows`, () => {
			const dir = mkdtempSync(join(tmpdir(), "mux-"));
			const socket = ["-f", "/dev/null", "-S", join(dir, "server")];
			const log = join(dir, "frames");
			const boundary = join(dir, "history");
			const tmux = (...args: string[]) =>
				execFileSync("tmux", [...socket, ...args], { encoding: "utf8", timeout: 5000 });
			const panes: string[][] = [];
			const rewrites: string[] = [];
			// Only the short paragraph leaves any labels on screen after the narrow paint.
			const liveAfterNarrow = history === 10 ? labels.slice(9) : [];
			try {
				tmux(
					"new-session",
					"-d",
					"-s",
					"test",
					"-x",
					"30",
					"-y",
					"5",
					"-e",
					"PI_TUI_KEYBOARD_PROTOCOL=0",
					"-e",
					`PI_TUI_WRITE_LOG=${log}`,
					...runtime,
					join(import.meta.dirname, "fixtures/tmux-resize-history.ts"),
					boundary,
					paragraph,
					";",
					"set-hook",
					"-g",
					"alert-bell",
					"wait-for -S painted",
				);
				let offset = 0;
				function capture(width: number, phase: "start" | "resize" | "focus" | "append"): void {
					tmux("wait-for", "painted");
					const bytes = readFileSync(log, "utf8");
					const frame = bytes.slice(offset);
					offset = bytes.length;
					assert.equal(countOccurrences(frame, FRAME_BEGIN), 1);
					assert.equal(countOccurrences(frame, FRAME_END), 1);
					if (phase !== "start") {
						for (const forbidden of ["HIST-00", SCREEN_CLEAR, SCROLLBACK_CLEAR, "\x1b[?1049h"]) {
							assert.ok(
								!frame.includes(forbidden),
								`replay or clear on ${phase} at ${width}: ${JSON.stringify(frame)}`,
							);
						}
						// The first native history row is the shell marker, not a label.
						const live = width === 15 ? labels.slice(history - 1) : liveAfterNarrow;
						for (const label of frame.match(/HIST-\d{2}/g) ?? []) {
							if (!live.includes(label)) rewrites.push(`${phase} at ${width}: ${label}`);
						}
					}
					// -J joins only tmux soft wraps. A hard wrap between words still needs a space.
					const rows = tmux("capture-pane", "-p", "-S", "-", "-J")
						.split("\n")
						.map((row) => row.trim())
						.filter(Boolean);
					if (phase === "append") assert.equal(rows.pop(), "APPENDED");
					assert.equal(rows.pop(), `READY-${width}x5`);
					const prefix = rows.slice(0, labels.length + 1);
					panes.push([...prefix, rows.slice(prefix.length).join(" ")]);
				}
				for (const [i, width] of widths.entries()) {
					if (i === 2) {
						tmux("copy-mode");
						tmux("send-keys", "-X", "history-top");
					}
					if (i > 0) tmux("resize-window", "-x", String(width), "-y", "5");
					capture(width, i === 0 ? "start" : "resize");
					if (i >= 2) {
						const reader = tmux("display-message", "-p", "#{pane_in_mode} #{copy_cursor_line}");
						assert.match(reader, /^1 SHELL-MARKER/);
					}
				}
				tmux("send-keys", "-X", "cancel");
				tmux("send-keys", "-l", "\x1b[I");
				capture(30, "focus");
				tmux("send-keys", "-l", "a");
				capture(30, "append");
				assert.equal(readFileSync(boundary, "utf8").trim(), String(history));
			} finally {
				spawnSync("tmux", [...socket, "kill-server"], { timeout: 5000 });
				rmSync(dir, { recursive: true, force: true });
			}
			assert.deepEqual(
				{ panes, rewrites },
				{ panes: [...widths, 30, 30].map(() => ["SHELL-MARKER", ...labels, paragraph]), rewrites: [] },
			);
		});
	}
}
