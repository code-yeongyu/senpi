import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { it } from "node:test";
import { fileURLToPath } from "node:url";

const fixture = fileURLToPath(new URL("./fixtures/exit-restore.ts", import.meta.url));

function exit(mode: "regular" | "fullscreen", action: string, expectedStatus = 0): string {
	const child = spawnSync(process.execPath, [fixture, mode, action], {
		encoding: "utf8",
		timeout: 10_000,
		env: {
			...process.env,
			TERM: "xterm-256color",
			TMUX: action === "tmux" ? "test" : undefined,
			TMUX_PANE: undefined,
			STY: undefined,
			ZELLIJ: undefined,
			TERMUX_VERSION: undefined,
			WT_SESSION: "exit-test",
			PI_TUI_KEYBOARD_PROTOCOL: action === "minimal" ? "0" : "1",
		},
	});
	assert.equal(child.status, expectedStatus, child.stderr);
	if (action === "failure") assert.match(child.stderr, /unexpected exit fixture failure/);
	if (action === "detach") assert.doesNotMatch(child.stderr, /EBADF|bad file descriptor/i);
	return child.stdout;
}

function count(output: string, sequence: string): number {
	return output.split(sequence).length - 1;
}

// senpi#9122: process.exit() bypasses ordinary stop() and does not flush asynchronous writes.
for (const mode of ["regular", "fullscreen"] as const) {
	it(`closes an interrupted ${mode} frame and restores terminal modes on direct exit`, () => {
		const output = exit(mode, "interrupt");
		const marker = "\x1b[?2026h\x1b[?7l";
		assert.ok(output.includes(marker));
		const restore = output.slice(output.lastIndexOf(marker) + marker.length);
		assert.ok(restore.startsWith("\x1b[?2026l"));
		assert.ok(restore.endsWith("\x1b[?25h"));
		for (const sequence of ["\x1b[?7h", "\x1b[?2031l", "\x1b]9;4;0\x07", "\x1b[?2004l", "\x1b[<u"]) {
			assert.equal(count(restore, sequence), 1, sequence);
		}
		for (const sequence of [
			"\x1b[?1006l",
			"\x1b[?1004l",
			"\x1b[?1003l",
			"\x1b[?1002l",
			"\x1b[?1000l",
			"\x1b[?1049l",
		]) {
			assert.equal(count(restore, sequence), mode === "fullscreen" ? 1 : 0, sequence);
		}
		if (mode === "fullscreen") assert.ok(restore.indexOf("\x1b[<u") < restore.indexOf("\x1b[?1049l"));
	});
}

for (const action of ["stop", "drain", "restart", "replay"]) {
	it(`balances each acquired screen and keyboard push exactly once across ${action}`, () => {
		const output = exit("fullscreen", action);
		const cycles = action === "restart" ? 2 : 1;
		for (const sequence of [
			"\x1b[?2004h",
			"\x1b[?2004l",
			"\x1b[>7u",
			"\x1b[<u",
			"\x1b[?1049h",
			"\x1b[?1049l",
			"\x1b[?1006l",
		]) {
			assert.equal(count(output, sequence), cycles, sequence);
		}
		assert.ok(output.lastIndexOf("\x1b[<u") < output.lastIndexOf("\x1b[?1049l"));
	});
}

it("leaves fullscreen without popping protocols it never acquired", () => {
	for (const action of ["partial", "minimal"]) {
		const output = exit("fullscreen", action);
		assert.equal(count(output, "\x1b[?1049h"), 1);
		assert.equal(count(output, "\x1b[?1049l"), 1);
		assert.equal(count(output, "\x1b[?2004l"), action === "partial" ? 0 : 1);
		assert.equal(count(output, "\x1b[?1006l"), action === "minimal" ? 0 : 1);
		assert.equal(count(output, "\x1b[<u"), 0);
		assert.equal(count(output, "\x1b[>4;0m"), 0);
	}
});

it("releases tmux focus reporting and modifyOtherKeys on direct regular exit", () => {
	const output = exit("regular", "tmux");
	for (const sequence of ["\x1b[?1004h", "\x1b[?1004l", "\x1b[>4;2m", "\x1b[>4;0m"]) {
		assert.equal(count(output, sequence), 1, sequence);
	}
});

it("leaves the screen once after an uncaught exception, preserving the failure status", () => {
	const output = exit("fullscreen", "failure", 1);
	assert.equal(count(output, "\x1b[?1049l"), 1);
	assert.ok(output.endsWith("\x1b[<u\x1b[?1049l\x1b[?25h"));
});

it("does not replace a nonzero exit status when stdout is already gone", () => {
	exit("fullscreen", "detach", 37);
});

it("releases only acquired mouse modes on regular and multiplexed fullscreen exit", () => {
	const regular = exit("regular", "mouse");
	const fullscreen = exit("fullscreen", "tmux");
	for (const [output, motionAndFocus] of [
		[regular, 0],
		[fullscreen, 1],
	] as const) {
		for (const sequence of ["\x1b[?1000h", "\x1b[?1006h", "\x1b[?1000l", "\x1b[?1006l"]) {
			assert.equal(count(output, sequence), 1, sequence);
		}
		assert.equal(count(output, "\x1b[?1003l"), 0);
		assert.equal(count(output, "\x1b[?1004l"), motionAndFocus);
		assert.equal(count(output, "\x1b[?1002l"), motionAndFocus);
	}
});
