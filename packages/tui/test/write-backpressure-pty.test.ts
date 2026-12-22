import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const pipeFixturePath = fileURLToPath(new URL("./fixtures/write-backpressure-pipe.ts", import.meta.url));
const drainFixturePath = fileURLToPath(new URL("./fixtures/write-backpressure-drain.ts", import.meta.url));
const realPtyFixturePath = fileURLToPath(new URL("./fixtures/write-backpressure-real-pty.ts", import.meta.url));

const BACKPRESSURE_PIPE_DRIVER = [
	"import json, os, select, subprocess, sys, time",
	"runtime, fixture = sys.argv[1], sys.argv[2]",
	"r_fd, w_fd = os.pipe()",
	"ctrl_r, ctrl_w = os.pipe()",
	"cmd = ['bun', fixture, str(ctrl_w)] if runtime == 'bun' else [sys.argv[3], '--import', 'tsx', fixture, str(ctrl_w)]",
	"env = {**os.environ, 'PI_TUI_KEYBOARD_PROTOCOL': '0', 'TERM': 'xterm-256color'}",
	"proc = subprocess.Popen(cmd, stdin=subprocess.DEVNULL, stdout=w_fd, stderr=subprocess.PIPE, pass_fds=(ctrl_w,), close_fds=True, env=env)",
	"os.close(w_fd)",
	"os.close(ctrl_w)",
	"ctrl_buf = bytearray()",
	"deadline = time.monotonic() + 10",
	"while b'FRAMES_WHILE_BACKPRESSURED=' not in ctrl_buf and time.monotonic() < deadline:",
	"    r, _, _ = select.select([ctrl_r], [], [], 0.2)",
	"    if r:",
	"        chunk = os.read(ctrl_r, 4096)",
	"        if not chunk: break",
	"        ctrl_buf.extend(chunk)",
	"out_buf = bytearray()",
	"while True:",
	"    r, _, _ = select.select([r_fd, ctrl_r], [], [], 0.2)",
	"    if r_fd in r:",
	"        chunk = os.read(r_fd, 65536)",
	"        if chunk: out_buf.extend(chunk)",
	"        else: break",
	"    if ctrl_r in r:",
	"        chunk = os.read(ctrl_r, 4096)",
	"        if chunk: ctrl_buf.extend(chunk)",
	"    if proc.poll() is not None and not r:",
	"        break",
	"rc = proc.wait(timeout=10)",
	"stderr = proc.stderr.read().decode('utf-8', 'replace')",
	"os.close(r_fd)",
	"os.close(ctrl_r)",
	"sys.stdout.write(json.dumps({'rc': rc, 'ctrl': ctrl_buf.decode('utf-8', 'replace'), 'outBytes': len(out_buf), 'hasFinal': b'FINAL_FRAME_60' in out_buf, 'stderr': stderr}))",
].join("\n");

const REAL_PTY_BACKPRESSURE_DRIVER = [
	"import fcntl, json, os, pty, select, struct, subprocess, sys, termios, time",
	"runtime, fixture, scenario, node_exe = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4]",
	"master, slave = pty.openpty()",
	"fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', 24, 80, 0, 0))",
	"ctrl_r, ctrl_w = os.pipe()",
	"cmd = ['bun', fixture, str(ctrl_w), scenario] if runtime == 'bun' else [node_exe, '--import', 'tsx', fixture, str(ctrl_w), scenario]",
	"env = {**os.environ, 'PI_TUI_KEYBOARD_PROTOCOL': '0', 'TERM': 'xterm-256color'}",
	"def preexec():",
	"    os.setsid()",
	"    fcntl.ioctl(0, termios.TIOCSCTTY, 0)",
	"proc = subprocess.Popen(cmd, stdin=slave, stdout=slave, stderr=subprocess.PIPE, pass_fds=(ctrl_w,), close_fds=True, preexec_fn=preexec, env=env)",
	"os.close(slave)",
	"os.close(ctrl_w)",
	"ctrl_buf = bytearray()",
	"def wait_ctrl(marker, timeout=10.0):",
	"    deadline = time.monotonic() + timeout",
	"    while marker not in ctrl_buf and time.monotonic() < deadline:",
	"        r, _, _ = select.select([ctrl_r], [], [], max(0.05, deadline - time.monotonic()))",
	"        if r:",
	"            c = os.read(ctrl_r, 4096)",
	"            if not c: break",
	"            ctrl_buf.extend(c)",
	"out_buf = bytearray()",
	"t0 = time.monotonic()",
	"if scenario == 'typing-and-drain':",
	"    wait_ctrl(b'READY_FOR_KEYS\\n')",
	"    os.write(master, b'hello')",
	"    wait_ctrl(b'TYPED_OK')",
	"    # Now drain master so the post-drain coalesced frame and exit complete.",
	"    deadline = time.monotonic() + 10.0",
	"    while time.monotonic() < deadline:",
	"        r, _, _ = select.select([master, ctrl_r], [], [], 0.2)",
	"        if master in r:",
	"            try:",
	"                c = os.read(master, 65536)",
	"                if c: out_buf.extend(c)",
	"                else: break",
	"            except OSError: break",
	"        if ctrl_r in r:",
	"            c = os.read(ctrl_r, 4096)",
	"            if c: ctrl_buf.extend(c)",
	"        if proc.poll() is not None and not r:",
	"            break",
	"elif scenario == 'exit-while-blocked':",
	"    wait_ctrl(b'EXIT_STOP_DONE\\n')",
	"    deadline = time.monotonic() + 10.0",
	"    while time.monotonic() < deadline:",
	"        r, _, _ = select.select([master], [], [], 0.2)",
	"        if not r:",
	"            if proc.poll() is not None: break",
	"            continue",
	"        try:",
	"            c = os.read(master, 65536)",
	"            if c: out_buf.extend(c)",
	"            else: break",
	"        except OSError: break",
	"elif scenario == 'never-drain':",
	"    # Never read master at all; verify child exits promptly without hanging.",
	"    wait_ctrl(b'NEVER_DRAIN_EXIT_OK\\n')",
	"rc = proc.wait(timeout=5)",
	"elapsed_ms = int((time.monotonic() - t0) * 1000)",
	"stderr = proc.stderr.read().decode('utf-8', 'replace')",
	"os.close(master)",
	"os.close(ctrl_r)",
	"out_text = out_buf.decode('utf-8', 'replace')",
	"sys.stdout.write(json.dumps({'rc': rc, 'elapsedMs': elapsed_ms, 'ctrl': ctrl_buf.decode('utf-8', 'replace'), 'outBytes': len(out_buf), 'hasLatest': 'STREAM_LATEST_50' in out_text, 'hasOld': 'STREAM_LATEST_10' in out_text, 'hasHello': 'hello' in out_text, 'hasFinalExitFrame': 'FINAL_EXIT_FRAME_TOKEN' in out_text, 'hasShowCursor': '\\x1b[?25h' in out_text, 'hasDisablePaste': '\\x1b[?2004l' in out_text, 'stderr': stderr}))",
].join("\n");

function runRealPipeBackpressure(runtime: "node" | "bun") {
	const result = spawnSync("python3", ["-c", BACKPRESSURE_PIPE_DRIVER, runtime, pipeFixturePath, process.execPath], {
		encoding: "utf8",
		timeout: 20_000,
	});
	assert.equal(result.status, 0, `driver failed: ${result.stderr}`);
	return JSON.parse(result.stdout) as {
		rc: number;
		ctrl: string;
		outBytes: number;
		hasFinal: boolean;
		stderr: string;
	};
}

interface RealPtyResult {
	rc: number;
	elapsedMs: number;
	ctrl: string;
	outBytes: number;
	hasLatest: boolean;
	hasOld: boolean;
	hasHello: boolean;
	hasFinalExitFrame: boolean;
	hasShowCursor: boolean;
	hasDisablePaste: boolean;
	stderr: string;
}

function runRealPtyScenario(
	runtime: "node" | "bun",
	scenario: "typing-and-drain" | "exit-while-blocked" | "never-drain",
): RealPtyResult {
	const result = spawnSync(
		"python3",
		["-c", REAL_PTY_BACKPRESSURE_DRIVER, runtime, realPtyFixturePath, scenario, process.execPath],
		{ encoding: "utf8", timeout: 25_000 },
	);
	assert.equal(result.status, 0, `real-PTY driver failed (${result.status}): ${result.stderr}`);
	return JSON.parse(result.stdout) as RealPtyResult;
}

function hasBinary(name: string): boolean {
	return spawnSync(name, ["--version"], { encoding: "utf8", timeout: 5_000 }).status === 0;
}

describe("senpi#3926 TUI stdout write backpressure", () => {
	it("coalesces scheduled frames while process.stdout is backpressured and flushes the latest frame on drain", () => {
		const child = spawnSync(process.execPath, ["--import", "tsx", drainFixturePath], {
			encoding: "utf8",
			timeout: 15_000,
			env: { ...process.env, PI_TUI_KEYBOARD_PROTOCOL: "0", TERM: "xterm-256color" },
		});
		assert.equal(
			child.status,
			0,
			`fixture failed (${child.status}):\nstdout=${child.stdout}\nstderr=${child.stderr}`,
		);
	});

	if (process.platform !== "win32" && hasBinary("python3")) {
		const runtimes: Array<"node" | "bun"> = hasBinary("bun") ? ["node", "bun"] : ["node"];
		for (const runtime of runtimes) {
			it(`bounds queued frames under real OS pipe backpressure and delivers the latest frame on drain (${runtime})`, () => {
				const run = runRealPipeBackpressure(runtime);
				assert.equal(run.rc, 0, `fixture failed rc=${run.rc} stderr=${run.stderr} ctrl=${run.ctrl}`);
				assert.ok(run.ctrl.includes("BACKPRESSURED=1"), `expected real OS pipe backpressure, ctrl=${run.ctrl}`);
				assert.ok(run.ctrl.includes("DRAINED"), `expected drain completion, ctrl=${run.ctrl}`);
				const match = /FRAMES_WHILE_BACKPRESSURED=(\d+)/.exec(run.ctrl);
				assert.ok(match, `missing backpressure metric in ctrl=${run.ctrl}`);
				assert.equal(Number(match[1]), 0, `expected 0 frames written while backpressured, got ${match[1]}`);
				assert.equal(run.hasFinal, true, "final coalesced frame must arrive after drain");
			});

			it(`keeps typing responsive while real PTY output is blocked and draws the newest frame after drain (${runtime})`, () => {
				const run = runRealPtyScenario(runtime, "typing-and-drain");
				assert.equal(run.rc, 0, `rc=${run.rc} stderr=${run.stderr} ctrl=${run.ctrl}`);
				assert.ok(run.ctrl.includes("BLOCKED=1"), `expected real kernel PTY backpressure, ctrl=${run.ctrl}`);
				assert.ok(run.ctrl.includes("TEXT=hello"), `typing must register while blocked, ctrl=${run.ctrl}`);
				const blockedMatch = /RENDERS_WHILE_BLOCKED=(\d+)/.exec(run.ctrl);
				assert.ok(
					blockedMatch && Number(blockedMatch[1]) === 0,
					`expected 0 renders while blocked, ctrl=${run.ctrl}`,
				);
				assert.equal(run.hasLatest, true, "newest coalesced frame STREAM_LATEST_50 must be drawn after drain");
				assert.equal(run.hasOld, false, "superseded intermediate frame STREAM_LATEST_10 must not be drawn");
				assert.equal(run.hasHello, true, "typed text hello must appear after drain");
			});

			it(`writes the final frame and terminal reset on exit while real PTY output is blocked (${runtime})`, () => {
				const run = runRealPtyScenario(runtime, "exit-while-blocked");
				assert.equal(run.rc, 0, `rc=${run.rc} stderr=${run.stderr} ctrl=${run.ctrl}`);
				assert.ok(run.ctrl.includes("BLOCKED=1"), `expected real kernel PTY backpressure, ctrl=${run.ctrl}`);
				assert.equal(run.hasFinalExitFrame, true, "final deferred frame must be written on exit");
				assert.equal(run.hasShowCursor, true, "cursor show (?25h) must be written on exit");
				assert.equal(run.hasDisablePaste, true, "bracketed paste disable (?2004l) must be written on exit");
			});

			it(`never hangs exit or grows buffered writes when a real PTY never drains (${runtime})`, () => {
				const run = runRealPtyScenario(runtime, "never-drain");
				assert.equal(run.rc, 0, `rc=${run.rc} stderr=${run.stderr} ctrl=${run.ctrl}`);
				assert.ok(run.ctrl.includes("BLOCKED=1"), `expected real kernel PTY backpressure, ctrl=${run.ctrl}`);
				const m = /rendersDelta=(\d+) writableDelta=(\d+)/.exec(run.ctrl);
				assert.ok(m, `missing never-drain stats in ctrl=${run.ctrl}`);
				assert.equal(Number(m[1]), 0, `expected 0 renders across 500 blocked updates, got ${m[1]}`);
				assert.equal(Number(m[2]), 0, `expected 0 buffered write growth across 500 blocked updates, got ${m[2]}`);
				assert.ok(run.elapsedMs < 5000, `exit must not hang on never-draining PTY (took ${run.elapsedMs}ms)`);
			});
		}
	}
});
