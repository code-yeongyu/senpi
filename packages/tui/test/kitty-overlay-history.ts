// senpi#9211. From packages/tui with Kitty 0.32.2, tmux 3.4, ImageMagick, xdotool, Node and Bun:
// xvfb-run -a node --test --import tsx --import ./test/setup-multiplexer-env.mjs test/kitty-overlay-history.ts
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";

const options = [
	"linux_display_server=x11",
	"shell_integration=disabled",
	"remember_window_size=no",
	"initial_window_width=20c",
	"initial_window_height=10c",
	"background=#000000",
	"foreground=#ffffff",
	"map f1 scroll_home",
	"sync_to_monitor=no",
	"update_check_interval=0",
];
const xdo = (...args: string[]) => execFileSync("xdotool", args, { encoding: "utf8", timeout: 5000 }).trim();

for (const [name, runtime] of Object.entries({ node: [process.execPath, "--import", "tsx"], bun: ["bun"] })) {
	for (const mux of [false, true]) {
		it(`${name} shows panel letters and preserves both Kitty images ${mux ? "inside tmux" : "in native scrollback"}`, async () => {
			const dir = mkdtempSync(join(tmpdir(), "kitty-"));
			const socket = ["-S", join(dir, "server")];
			const config = join(dir, "tmux.conf");
			writeFileSync(
				config,
				"set -g status off\nset -g allow-passthrough on\nset -g focus-events on\nset -as terminal-features ',xterm-kitty:RGB'\nset -g default-terminal tmux-256color\n",
			);
			const title = `bands-${process.pid}-${name}-${mux}`;
			const env = {
				...process.env,
				HOME: dir,
				XDG_CACHE_HOME: dir,
				LIBGL_ALWAYS_SOFTWARE: "1",
				PI_TUI_KEYBOARD_PROTOCOL: "0",
				TERM_PROGRAM: undefined,
				TERM_PROGRAM_VERSION: undefined,
				PI_IMAGE_PROTOCOL: undefined,
				PI_TUI_TMUX_KITTY_TERMINAL: undefined,
			};
			const kitty = spawn(
				"kitty",
				[
					"--config",
					"NONE",
					"--title",
					title,
					...options.flatMap((opt) => ["-o", opt]),
					...(mux ? ["tmux", ...socket, "-f", config, "new-session"] : []),
					...runtime,
					join(import.meta.dirname, "fixtures/kitty-overlay-history.ts"),
				],
				{ env, stdio: "inherit" },
			);
			const exited = once(kitty, "exit");
			try {
				const win = xdo("search", "--sync", "--onlyvisible", "--name", `^${title}$`).split("\n")[0];
				xdo("windowfocus", win);
				const geom = xdo("getwindowgeometry", "--shell", win);
				const width = Number(/WIDTH=(\d+)/.exec(geom)?.[1]);
				const height = Number(/HEIGHT=(\d+)/.exec(geom)?.[1]);
				const cw = width / 20;
				const ch = height / 10;
				const pixel = (im: Buffer, x: number, y: number) =>
					im.readUIntBE((Math.floor(y) * width + Math.floor(x)) * 3, 3);
				function frame(phase: number): Buffer {
					const deadline = performance.now() + 5000;
					do {
						const im = execFileSync("import", ["-window", win, "-depth", "8", "rgb:-"], { timeout: 5000 });
						const marker = phase === 50 ? pixel(im, 4.5 * cw, 0.5 * ch) : pixel(im, 18.5 * cw, 3.5 * ch);
						if (marker === 0x196400 + phase) return im;
					} while (performance.now() < deadline);
					throw new Error(`No phase marker for ${phase}`);
				}
				function band(im: Buffer, row: number, expected: number, columns = 4): void {
					for (let col = 0; col < columns; col++)
						assert.equal(pixel(im, (col + 0.5) * cw, (row + 0.5) * ch), expected, `row ${row} column ${col}`);
				}
				const key = (key: string) => xdo("key", "--delay", "0", key);
				band(frame(100), 1, 0x0000ff);
				key("o");
				const open = frame(150);
				band(open, 1, 0x0000ff, 2);
				for (let col = 2; col < 7; col++) {
					let glyph = false;
					for (let y = ch; y < 2 * ch; y++)
						for (let x = col * cw; x < (col + 1) * cw; x++) {
							const color = pixel(open, x, y);
							assert.notEqual(color, 0x0000ff, `image obscures column ${col}`);
							if ((color & 0x808080) === 0x808080) glyph = true;
						}
					assert.ok(glyph, `missing glyph at ${col}`);
				}
				key("c");
				band(frame(200), 1, 0x0000ff);
				if (mux)
					execFileSync("tmux", [...socket, "copy-mode", ";", "send-keys", "-X", "history-top"], { timeout: 5000 });
				else key("F1");
				const history = frame(50);
				[0xffff00, 0x00ffff, 0xffffff, 0x808080].forEach((color, i) => band(history, 1 + i, color));
				[0xff0000, 0x00ff00, 0x0000ff, 0xff00ff].forEach((color, i) => band(history, 5 + i, color));
			} finally {
				if (mux) spawnSync("tmux", [...socket, "kill-server"], { timeout: 5000 });
				kitty.kill();
				await exited;
				rmSync(dir, { recursive: true, force: true });
			}
		});
	}
}
