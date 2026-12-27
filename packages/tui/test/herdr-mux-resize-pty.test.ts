import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const fixturePath = fileURLToPath(new URL("./fixtures/resize-pty.ts", import.meta.url));

const PTY_RESIZE_DRIVER = [
	"import fcntl, json, os, pty, select, signal, struct, subprocess, sys, termios, time",
	"runtime, fixture, env_json, resizes_json = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4]",
	"extra_env = json.loads(env_json)",
	"resizes = json.loads(resizes_json)",
	"master, slave = pty.openpty()",
	"init_cols, init_rows = resizes[0]",
	"fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', init_rows, init_cols, 0, 0))",
	"env = {k: v for k, v in os.environ.items() if k not in ('TMUX', 'TMUX_PANE', 'STY', 'ZELLIJ', 'HERDR_PANE_ID', 'HC_TERMINAL_ID', 'HERDR_ENV', 'TERM_PROGRAM')}",
	"env.update({'TERM': 'xterm-256color', 'PI_TUI_KEYBOARD_PROTOCOL': '0', **extra_env})",
	"cmd = ['bun', fixture, '20'] if runtime == 'bun' else [sys.argv[5], '--import', 'tsx', fixture, '20']",
	"def preexec():",
	"    os.setsid()",
	"    fcntl.ioctl(0, termios.TIOCSCTTY, 0)",
	"proc = subprocess.Popen(cmd, stdin=slave, stdout=slave, stderr=subprocess.PIPE, close_fds=True, preexec_fn=preexec, env=env)",
	"os.close(slave)",
	"def read_until(marker, timeout=8.0):",
	"    buf = bytearray()",
	"    deadline = time.monotonic() + timeout",
	"    while marker not in buf and time.monotonic() < deadline:",
	"        r, _, _ = select.select([master], [], [], max(0.05, deadline - time.monotonic()))",
	"        if not r: continue",
	"        chunk = os.read(master, 65536)",
	"        if not chunk: break",
	"        buf.extend(chunk)",
	"    return bytes(buf)",
	"initial = read_until(b'\\x1b[?2026l')",
	"frames = []",
	"for cols, rows in resizes[1:]:",
	"    fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack('HHHH', rows, cols, 0, 0))",
	"    os.killpg(os.getpgid(proc.pid), signal.SIGWINCH)",
	"    frames.append(read_until(b'\\x1b[?2026l').decode('utf-8', 'replace'))",
	"proc.send_signal(signal.SIGUSR1)",
	"rc = proc.wait(timeout=8)",
	"os.close(master)",
	"sys.stdout.write(json.dumps({'rc': rc, 'initial': initial.decode('utf-8', 'replace'), 'frames': frames}))",
].join("\n");

function runRealPtyResize(
	runtime: "node" | "bun",
	extraEnv: Record<string, string>,
	resizes: Array<[number, number]>,
): { rc: number; initial: string; frames: string[] } {
	const result = spawnSync(
		"python3",
		[
			"-c",
			PTY_RESIZE_DRIVER,
			runtime,
			fixturePath,
			JSON.stringify(extraEnv),
			JSON.stringify(resizes),
			process.execPath,
		],
		{ encoding: "utf8", timeout: 20_000 },
	);
	assert.equal(result.status, 0, `driver failed: ${result.stderr}`);
	return JSON.parse(result.stdout) as { rc: number; initial: string; frames: string[] };
}

function hasBinary(name: string): boolean {
	return spawnSync(name, ["--version"], { encoding: "utf8", timeout: 5_000 }).status === 0;
}

describe("senpi#6247 herdr / Herdr.app real PTY resize", () => {
	if (process.platform !== "win32" && hasBinary("python3")) {
		const runtimes: Array<"node" | "bun"> = hasBinary("bun") ? ["node", "bun"] : ["node"];
		for (const runtime of runtimes) {
			for (const [label, extraEnv] of [
				["HERDR_PANE_ID", { HERDR_PANE_ID: "w46:p5E" }],
				["HC_TERMINAL_ID", { HC_TERMINAL_ID: "hc-term-1" }],
				["HERDR_ENV=1", { HERDR_ENV: "1" }],
			] as const) {
				it(`repaints only the viewport on real SIGWINCH resize under ${label} (${runtime})`, () => {
					const run = runRealPtyResize(runtime, { ...extraEnv }, [
						[40, 6],
						[55, 6],
					]);
					assert.equal(run.rc, 0);
					const resizeFrame = run.frames[0] ?? "";
					assert.ok(resizeFrame.includes("\x1b[?2026h"), "missing sync begin");
					assert.ok(resizeFrame.includes("\x1b[?2026l"), "missing sync end");
					assert.equal(
						resizeFrame.includes("\x1b[2J"),
						false,
						"herdr resize must not emit full screen clear ESC[2J",
					);
					assert.equal(resizeFrame.includes("\x1b[3J"), false, "herdr resize must not clear scrollback ESC[3J");
					assert.equal(
						resizeFrame.includes("transcript line 0"),
						false,
						"herdr resize must not re-emit offscreen transcript line 0",
					);
					assert.ok(resizeFrame.includes("transcript line 19"), "visible tail row must be repainted");
				});
			}

			it(`keeps full screen+scrollback clear on real SIGWINCH resize outside any multiplexer (${runtime})`, () => {
				const run = runRealPtyResize(runtime, {}, [
					[40, 6],
					[55, 6],
				]);
				assert.equal(run.rc, 0);
				const resizeFrame = run.frames[0] ?? "";
				assert.ok(resizeFrame.includes("\x1b[2J"), "non-mux POSIX resize should clear screen");
				assert.ok(resizeFrame.includes("\x1b[3J"), "non-mux POSIX resize should clear scrollback");
			});
		}
	}
});
