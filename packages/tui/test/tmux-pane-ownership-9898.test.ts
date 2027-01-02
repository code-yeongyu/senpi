import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { tmuxPaneReader } from "../src/pane-text.ts";

describe("tmuxPaneReader ownership verification (senpi#9898)", () => {
	it("rejects a foreign TMUX_PANE whose pane_tty rdev differs from stdout and stops querying tmux", async () => {
		let execCount = 0;
		const reader = tmuxPaneReader({
			env: { TMUX: "/tmp/tmux-1000/default,123,0", TMUX_PANE: "%0" },
			stdoutRdev: () => 2001,
			ttyRdev: () => 1001,
			execTmux: (_args, cb) => {
				execCount++;
				cb(null, "46 2 /dev/pts/1\nline1\nline2\n");
			},
		});
		assert.ok(reader !== undefined);
		assert.strictEqual(await reader(), undefined);
		assert.strictEqual(await reader(), undefined);
		assert.strictEqual(execCount, 1, "must latch off foreign TMUX_PANE after first mismatch");
	});

	it("still reads a real tmux pane running inside DoriTerm/herdr when pane_tty rdev matches stdout", async () => {
		let execCount = 0;
		const reader = tmuxPaneReader({
			env: { TMUX: "/tmp/tmux-1000/default,123,0", TMUX_PANE: "%3", DORITERM: "1", HC_PANE_ID: "t1" },
			stdoutRdev: () => 3003,
			ttyRdev: (p) => (p === "/dev/pts/9" ? 3003 : 9999),
			execTmux: (_args, cb) => {
				execCount++;
				cb(null, "46 2 /dev/pts/9\nline1\nline2\n");
			},
		});
		assert.ok(reader !== undefined);
		const pane = await reader();
		assert.deepEqual(pane, { columns: 46, height: 2, rows: ["line1", "line2"] });
		assert.strictEqual(execCount, 1);
	});

	it("keeps reading after fd 1 is redirected to a log pipe (rdev=0) after construction", async () => {
		let fd1Redirected = false;
		let execCount = 0;
		const reader = tmuxPaneReader({
			env: { TMUX: "/tmp/tmux-1000/default,123,0", TMUX_PANE: "%0" },
			stdoutRdev: () => (fd1Redirected ? 0 : 34821),
			ttyRdev: () => 34821,
			execTmux: (_args, cb) => {
				execCount++;
				cb(null, "46 2 /dev/pts/5\nline1\nline2\n");
			},
		});
		assert.ok(reader !== undefined);
		assert.ok((await reader()) !== undefined);
		fd1Redirected = true;
		assert.ok((await reader()) !== undefined, "must not latch foreignPane after fd 1 redirect");
		assert.ok((await reader()) !== undefined, "must continue reading on subsequent resizes");
		assert.strictEqual(execCount, 3);
	});

	it("falls back to fd 0 when constructed after fd 1 is already a non-tty pipe", async () => {
		const reader = tmuxPaneReader({
			env: { TMUX: "/tmp/tmux-1000/default,123,0", TMUX_PANE: "%0" },
			isStdoutTty: () => true,
			fdStat: (fd) =>
				fd === 1
					? { isCharacterDevice: () => false, rdev: 0 }
					: fd === 0
						? { isCharacterDevice: () => true, rdev: 34821 }
						: undefined,
			ttyRdev: () => 34821,
			execTmux: (_args, cb) => cb(null, "46 2 /dev/pts/5\nline1\nline2\n"),
		});
		assert.ok(reader !== undefined);
		assert.deepEqual(await reader(), { columns: 46, height: 2, rows: ["line1", "line2"] });
	});
});
