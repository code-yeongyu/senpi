import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import xtermHeadless from "@xterm/headless";

const { Terminal } = xtermHeadless;
const fixturePath = fileURLToPath(new URL("./fixtures/windows-resize-pty.ts", import.meta.url));
const conptyScriptPath = fileURLToPath(new URL("./fixtures/windows-conpty-resize.ps1", import.meta.url));

const PTY_RESIZE_DRIVER = [
	"import fcntl, json, os, pty, select, signal, struct, subprocess, sys, termios, time",
	"runtime, fixture, mode, resizes_json = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4]",
	"resizes = json.loads(resizes_json)",
	"master, slave = pty.openpty()",
	"init_cols, init_rows = resizes[0]",
	"fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', init_rows, init_cols, 0, 0))",
	"env = {k: v for k, v in os.environ.items() if k not in ('TMUX', 'TMUX_PANE', 'STY', 'ZELLIJ', 'HERDR_PANE_ID', 'HC_TERMINAL_ID', 'HERDR_ENV', 'TERM_PROGRAM')}",
	"env.update({'TERM': 'xterm-256color', 'PI_TUI_KEYBOARD_PROTOCOL': '0', 'WT_SESSION': 'wt-resize-test'})",
	"cmd = ['bun', fixture, '30', mode] if runtime == 'bun' else [sys.argv[5], '--import', 'tsx', fixture, '30', mode]",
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

interface ResizeCapture {
	rc: number;
	initial: string;
	frames: string[];
}

function runPosixPtyResize(
	runtime: "node" | "bun",
	mode: "simulate-win32" | "native",
	resizes: Array<[number, number]>,
): ResizeCapture {
	const result = spawnSync(
		"python3",
		["-c", PTY_RESIZE_DRIVER, runtime, fixturePath, mode, JSON.stringify(resizes), process.execPath],
		{ encoding: "utf8", timeout: 20_000 },
	);
	assert.equal(result.status, 0, `driver failed: ${result.stderr}`);
	return JSON.parse(result.stdout) as ResizeCapture;
}

function runWindowsConPtyResize(): ResizeCapture {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "senpi-conpty-resize-"));
	const outFile = path.join(dir, "capture.json");
	try {
		const result = spawnSync(
			"powershell.exe",
			[
				"-NoProfile",
				"-NonInteractive",
				"-ExecutionPolicy",
				"Bypass",
				"-File",
				conptyScriptPath,
				process.execPath,
				fixturePath,
				outFile,
			],
			{ encoding: "utf8", timeout: 45_000 },
		);
		assert.equal(
			result.status,
			0,
			`ConPTY driver failed (${result.status}):\nstdout=${result.stdout}\nstderr=${result.stderr}`,
		);
		const raw = fs.readFileSync(outFile, "utf8").replace(/^\uFEFF/, "");
		return JSON.parse(raw) as ResizeCapture;
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
}

async function replayInXterm(capture: ResizeCapture, resizes: Array<[number, number]>) {
	const initialSize = resizes[0];
	assert.ok(initialSize, "resizes must include initial dimensions");
	const [initCols, initRows] = initialSize;
	const term = new Terminal({ cols: initCols, rows: initRows, allowProposedApi: true, scrollback: 1000 });
	const write = (chunk: string) => new Promise<void>((resolve) => term.write(chunk, resolve));
	try {
		await write(capture.initial);
		for (let i = 0; i < capture.frames.length; i++) {
			const nextSize = resizes[i + 1];
			const frame = capture.frames[i];
			if (!nextSize || frame === undefined) continue;
			const [cols, rows] = nextSize;
			term.resize(cols, rows);
			await write(frame);
		}
		const buf = term.buffer.active;
		const allLines: string[] = [];
		for (let y = 0; y < buf.length; y++) {
			allLines.push((buf.getLine(y)?.translateToString(true) ?? "").trimEnd());
		}
		const viewport: string[] = [];
		for (let y = 0; y < term.rows; y++) {
			viewport.push((buf.getLine(buf.baseY + y)?.translateToString(true) ?? "").trimEnd());
		}
		return { allLines, viewport };
	} finally {
		term.dispose();
	}
}

function hasBinary(name: string): boolean {
	return spawnSync(name, ["--version"], { encoding: "utf8", timeout: 5_000 }).status === 0;
}

describe("senpi#3405 Windows non-mux real PTY resize", () => {
	if (process.platform === "win32") {
		it("narrows and widens on real Windows ConPTY without scrollback pile-up or stale rows", async () => {
			const resizes: Array<[number, number]> = [
				[60, 8],
				[40, 8],
				[60, 8],
			];
			const run = runWindowsConPtyResize();
			assert.equal(run.rc, 0, `ConPTY fixture exited ${run.rc}`);
			for (const [index, frame] of run.frames.entries()) {
				assert.equal(frame.includes("\x1b[3J"), false, `ConPTY frame ${index}: must not clear scrollback`);
				assert.equal(frame.includes("msg-00"), false, `ConPTY frame ${index}: must not re-emit offscreen msg-00`);
				assert.ok(frame.includes("msg-29"), `ConPTY frame ${index}: must repaint visible tail msg-29`);
			}
			const { allLines, viewport } = await replayInXterm(run, resizes);
			const msg00Count = allLines.filter((line) => line.includes("msg-00")).length;
			assert.ok(msg00Count <= 1, `msg-00 piled up ${msg00Count} times in ConPTY buffer`);
			const tailMatches = viewport.filter((line) => /^msg-2[2-9] alpha beta gamma delta epsilon zeta$/.test(line));
			assert.equal(
				tailMatches.length,
				8,
				`expected clean 8-row widened tail without stale lines, got:\n${viewport.join("\n")}`,
			);
		});
	}

	if (process.platform !== "win32" && hasBinary("python3")) {
		const runtimes: Array<"node" | "bun"> = hasBinary("bun") ? ["node", "bun"] : ["node"];
		for (const runtime of runtimes) {
			it(`repaints only the viewport on real narrow, widen, and height SIGWINCH resizes under win32 policy (${runtime})`, async () => {
				const resizes: Array<[number, number]> = [
					[60, 8],
					[40, 8],
					[60, 8],
					[60, 6],
				];
				const run = runPosixPtyResize(runtime, "simulate-win32", resizes);
				assert.equal(run.rc, 0);
				for (const [index, frame] of run.frames.entries()) {
					assert.ok(frame.includes("\x1b[?2026h"), `frame ${index}: missing sync begin`);
					assert.ok(frame.includes("\x1b[?2026l"), `frame ${index}: missing sync end`);
					assert.equal(
						frame.includes("\x1b[2J"),
						false,
						`frame ${index}: must not clear screen on Windows resize`,
					);
					assert.equal(
						frame.includes("\x1b[3J"),
						false,
						`frame ${index}: must not clear scrollback on Windows resize`,
					);
					assert.equal(
						frame.includes("msg-00"),
						false,
						`frame ${index}: must not re-emit offscreen msg-00 into scrollback`,
					);
					assert.ok(frame.includes("msg-29"), `frame ${index}: visible tail row must be repainted`);
				}
				const { allLines, viewport } = await replayInXterm(run, resizes);
				const msg00Count = allLines.filter((line) => line.includes("msg-00")).length;
				assert.equal(msg00Count, 1, `msg-00 must appear exactly once, got ${msg00Count}`);
				assert.deepEqual(
					viewport,
					Array.from({ length: 6 }, (_, idx) => `msg-${24 + idx} alpha beta gamma delta epsilon zeta`),
				);
			});

			it(`keeps normal non-Windows terminal width narrow-and-widen repaint clean with no stale or duplicated lines (${runtime})`, async () => {
				const resizes: Array<[number, number]> = [
					[60, 8],
					[40, 8],
					[60, 8],
				];
				const run = runPosixPtyResize(runtime, "native", resizes);
				assert.equal(run.rc, 0);
				const { allLines, viewport } = await replayInXterm(run, resizes);
				for (let i = 0; i < 30; i++) {
					const tag = `msg-${String(i).padStart(2, "0")}`;
					const occurrences = allLines.filter((line) => line.includes(tag)).length;
					assert.equal(
						occurrences,
						1,
						`normal terminal width resize duplicated or lost ${tag} (count=${occurrences})`,
					);
				}
				assert.deepEqual(
					viewport,
					Array.from({ length: 8 }, (_, idx) => `msg-${22 + idx} alpha beta gamma delta epsilon zeta`),
				);
			});
		}
	}
});
