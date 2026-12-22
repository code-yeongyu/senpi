import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const pipeFixturePath = fileURLToPath(new URL("./fixtures/write-backpressure-pipe.ts", import.meta.url));
const drainFixturePath = fileURLToPath(new URL("./fixtures/write-backpressure-drain.ts", import.meta.url));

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
		}
	}
});
