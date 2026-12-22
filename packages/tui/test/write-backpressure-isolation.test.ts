import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { constants, statSync } from "node:fs";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { closeFdQuietly, openVerifiedTtyFd } from "../src/stdout-tty.ts";

const fixturePath = fileURLToPath(new URL("./fixtures/write-backpressure-isolation-child.ts", import.meta.url));

const stdoutTtyFixturePath = fileURLToPath(new URL("./fixtures/stdout-tty-child.ts", import.meta.url));

const ISOLATION_DRIVER = [
	"import fcntl, json, os, pty, select, signal, struct, subprocess, sys, termios, time",
	"runtime, fixture, scenario, node_exe = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4]",
	"env = {**os.environ, 'PI_TUI_KEYBOARD_PROTOCOL': '0', 'TERM': 'xterm-256color'}",
	"if scenario == 'two-pty':",
	"    mA, sA = pty.openpty(); mB, sB = pty.openpty()",
	"    for s in (sA, sB): fcntl.ioctl(s, termios.TIOCSWINSZ, struct.pack('HHHH', 24, 80, 0, 0))",
	"    cmd = ['bun', fixture, 'two-pty'] if runtime == 'bun' else [node_exe, '--import', 'tsx', fixture, 'two-pty']",
	"    def preexec(): os.setsid(); fcntl.ioctl(0, termios.TIOCSCTTY, 0)",
	"    p = subprocess.Popen(cmd, stdin=sA, stdout=sB, stderr=subprocess.PIPE, close_fds=True, preexec_fn=preexec, env=env)",
	"    os.close(sA); os.close(sB)",
	"    bufA, bufB = bytearray(), bytearray()",
	"    dl = time.monotonic() + 8",
	"    while time.monotonic() < dl:",
	"        r, _, _ = select.select([mA, mB], [], [], 0.05)",
	"        for m, b in ((mA, bufA), (mB, bufB)):",
	"            if m in r:",
	"                try:",
	"                    c = os.read(m, 65536)",
	"                    if c: b.extend(c)",
	"                except OSError: pass",
	"        if p.poll() is not None and not r: break",
	"    rc = p.wait(timeout=5); err = p.stderr.read().decode('utf-8','replace')",
	"    os.close(mA); os.close(mB)",
	"    sys.stdout.write(json.dumps({'rc': rc, 'ptyA': bufA.decode('utf-8','replace'), 'ptyB': bufB.decode('utf-8','replace'), 'stderr': err}))",
	"elif scenario == 'no-ctty':",
	"    m, s = pty.openpty()",
	"    fcntl.ioctl(s, termios.TIOCSWINSZ, struct.pack('HHHH', 24, 80, 0, 0))",
	"    cmd = ['bun', fixture, 'no-ctty'] if runtime == 'bun' else [node_exe, '--import', 'tsx', fixture, 'no-ctty']",
	"    def preexec(): os.setsid()",
	"    p = subprocess.Popen(cmd, stdin=s, stdout=s, stderr=subprocess.PIPE, close_fds=True, preexec_fn=preexec, env=env)",
	"    os.close(s)",
	"    buf = bytearray(); dl = time.monotonic() + 8",
	"    while time.monotonic() < dl:",
	"        r, _, _ = select.select([m], [], [], 0.05)",
	"        if r:",
	"            try:",
	"                c = os.read(m, 65536)",
	"                if c: buf.extend(c)",
	"                else: break",
	"            except OSError: break",
	"        if p.poll() is not None and not r: break",
	"    rc = p.wait(timeout=5); err = p.stderr.read().decode('utf-8','replace'); os.close(m)",
	"    sys.stdout.write(json.dumps({'rc': rc, 'out': buf.decode('utf-8','replace'), 'stderr': err}))",
	"elif scenario == 'ordering-under-backpressure':",
	"    m, s = pty.openpty(); ctrl_r, ctrl_w = os.pipe()",
	"    fcntl.ioctl(s, termios.TIOCSWINSZ, struct.pack('HHHH', 24, 80, 0, 0))",
	"    cmd = ['bun', fixture, scenario, str(ctrl_w)] if runtime == 'bun' else [node_exe, '--import', 'tsx', fixture, scenario, str(ctrl_w)]",
	"    def preexec(): os.setsid(); fcntl.ioctl(0, termios.TIOCSCTTY, 0)",
	"    p = subprocess.Popen(cmd, stdin=s, stdout=s, stderr=subprocess.PIPE, pass_fds=(ctrl_w,), close_fds=True, preexec_fn=preexec, env=env)",
	"    os.close(s); os.close(ctrl_w)",
	"    ctrl_buf = bytearray(); dl = time.monotonic() + 8",
	"    while b'ORDER_QUEUED' not in ctrl_buf and time.monotonic() < dl:",
	"        if select.select([ctrl_r], [], [], 0.1)[0]:",
	"            c = os.read(ctrl_r, 4096)",
	"            if not c: break",
	"            ctrl_buf.extend(c)",
	"    buf = bytearray(); dl = time.monotonic() + 8",
	"    while time.monotonic() < dl:",
	"        r, _, _ = select.select([m], [], [], 0.05)",
	"        if r:",
	"            try:",
	"                c = os.read(m, 65536)",
	"                if c: buf.extend(c)",
	"                else: break",
	"            except OSError: break",
	"        if p.poll() is not None and not r: break",
	"    rc = p.wait(timeout=5); err = p.stderr.read().decode('utf-8','replace'); os.close(m); os.close(ctrl_r)",
	"    out = buf.decode('utf-8','replace')",
	"    sys.stdout.write(json.dumps({'rc': rc, 'ctrl': ctrl_buf.decode('utf-8','replace'), 'idxFrame': out.find('QUEUED_TUI_FRAME_FIRST'), 'idxOutside': out.find('OUTSIDE_STDOUT_SECOND'), 'idxReset': out.rfind('\\x1b[?25h'), 'stderr': err}))",
	"elif scenario == 'closed-terminal-detection':",
	"    m, s = pty.openpty(); ctrl_r, ctrl_w = os.pipe()",
	"    fcntl.ioctl(s, termios.TIOCSWINSZ, struct.pack('HHHH', 24, 80, 0, 0))",
	"    cmd = ['bun', fixture, scenario, str(ctrl_w)] if runtime == 'bun' else [node_exe, '--import', 'tsx', fixture, scenario, str(ctrl_w)]",
	"    def preexec(): os.setsid()",
	"    p = subprocess.Popen(cmd, stdin=s, stdout=s, stderr=subprocess.PIPE, pass_fds=(ctrl_w,), close_fds=True, preexec_fn=preexec, env=env)",
	"    os.close(s); os.close(ctrl_w)",
	"    ctrl_buf = bytearray(); dl = time.monotonic() + 8",
	"    while b'READY_FOR_CLOSE\\n' not in ctrl_buf and time.monotonic() < dl:",
	"        if select.select([ctrl_r], [], [], 0.1)[0]:",
	"            c = os.read(ctrl_r, 4096)",
	"            if not c: break",
	"            ctrl_buf.extend(c)",
	"    os.close(m)",
	"    p.send_signal(signal.SIGUSR1)",
	"    rc = p.wait(timeout=8)",
	"    while select.select([ctrl_r], [], [], 0.05)[0]:",
	"        c = os.read(ctrl_r, 4096)",
	"        if not c: break",
	"        ctrl_buf.extend(c)",
	"    err = p.stderr.read().decode('utf-8','replace'); os.close(ctrl_r)",
	"    sys.stdout.write(json.dumps({'rc': rc, 'ctrl': ctrl_buf.decode('utf-8','replace'), 'stderr': err}))",
].join("\n");

// On macOS the child runs in a sandbox that refuses /usr/bin/tty, so starting it would fail the lookup.
const STDOUT_TTY_DRIVER = [
	"import json, os, pty, subprocess, sys",
	"m, s = pty.openpty()",
	"guard = ['/usr/bin/sandbox-exec', '-p', '(version 1)(allow default)(deny process-exec (literal \"/usr/bin/tty\"))'] if sys.platform == 'darwin' else []",
	"blocked = subprocess.run([*guard, '/usr/bin/tty'], stdin=s, capture_output=True).returncode != 0 if guard else None",
	"p = subprocess.run([*guard, *sys.argv[1:]], stdin=subprocess.DEVNULL, stdout=s, stderr=subprocess.PIPE, text=True, timeout=15)",
	"print(json.dumps({'rc': p.returncode, 'expected': os.ttyname(s), 'blocked': blocked, 'stderr': p.stderr}))",
].join("\n");

function runIsolation(runtime: "node" | "bun", scenario: string) {
	const res = spawnSync("python3", ["-c", ISOLATION_DRIVER, runtime, fixturePath, scenario, process.execPath], {
		encoding: "utf8",
		timeout: 20_000,
	});
	assert.equal(res.status, 0, `isolation driver failed (${res.status}): ${res.stderr}`);
	return JSON.parse(res.stdout) as Record<string, unknown>;
}

function hasBinary(name: string): boolean {
	return spawnSync(name, ["--version"], { encoding: "utf8", timeout: 5_000 }).status === 0;
}

describe("senpi#3926 private stdout TTY isolation, ordering, and closed-terminal detection", () => {
	if (process.platform !== "win32" && hasBinary("python3")) {
		const runtimes: Array<"node" | "bun"> = hasBinary("bun") ? ["node", "bun"] : ["node"];
		for (const runtime of runtimes) {
			it(`writes frames to redirected stdout PTY B and zero bytes to controlling PTY A (${runtime})`, () => {
				const out = runIsolation(runtime, "two-pty");
				assert.equal(out.rc, 0, `stderr=${String(out.stderr)}`);
				assert.ok(String(out.ptyB).includes("MARKER_TWO-PTY"), `stdout PTY B missing frame: ${String(out.ptyB)}`);
				assert.equal(
					String(out.ptyA).length,
					0,
					`controlling PTY A must receive 0 bytes, got: ${String(out.ptyA)}`,
				);
			});

			it(`renders cleanly when started without a controlling terminal (${runtime})`, () => {
				const out = runIsolation(runtime, "no-ctty");
				assert.equal(out.rc, 0, `stderr=${String(out.stderr)}`);
				assert.ok(String(out.out).includes("MARKER_NO-CTTY"), `stdout PTY missing frame without ctty`);
			});

			it(`preserves FIFO ordering between queued TUI frames, outside stdout writes, and exit reset (${runtime})`, () => {
				const out = runIsolation(runtime, "ordering-under-backpressure");
				assert.equal(out.rc, 0, `stderr=${String(out.stderr)}`);
				const idxFrame = Number(out.idxFrame);
				const idxOutside = Number(out.idxOutside);
				const idxReset = Number(out.idxReset);
				assert.ok(idxFrame >= 0, `missing QUEUED_TUI_FRAME_FIRST`);
				assert.ok(idxOutside > idxFrame, `outside write (${idxOutside}) overtook queued TUI frame (${idxFrame})`);
				assert.ok(idxReset > idxOutside, `exit reset (${idxReset}) overtook outside write (${idxOutside})`);
			});

			it(`still reports closed-terminal EIO on process.stdout so the process terminates cleanly (${runtime})`, () => {
				const out = runIsolation(runtime, "closed-terminal-detection");
				assert.equal(
					out.rc,
					42,
					`expected closed-terminal handler exit 42, got ${String(out.rc)} ctrl=${String(out.ctrl)} stderr=${String(out.stderr)}`,
				);
				assert.match(String(out.ctrl), /STDOUT_ERROR=(?:EIO|EPIPE)/);
			});
		}

		it("refuses a terminal path whose device number does not match, so output stays on the ordinary path", () => {
			const { rdev } = statSync("/dev/null");
			const fd = openVerifiedTtyFd("/dev/null", rdev, constants.O_WRONLY);
			assert.notEqual(fd, undefined);
			closeFdQuietly(fd);
			assert.equal(openVerifiedTtyFd("/dev/zero", rdev, constants.O_WRONLY), undefined);
		});

		if (runtimes.includes("bun")) {
			it("reopens the terminal behind fd 1 without starting /usr/bin/tty (bun)", (t) => {
				const res = spawnSync("python3", ["-c", STDOUT_TTY_DRIVER, "bun", stdoutTtyFixturePath], {
					encoding: "utf8",
					timeout: 20_000,
				});
				assert.equal(res.status, 0, res.stderr);
				const out = JSON.parse(res.stdout) as {
					rc: number;
					expected: string;
					blocked: boolean | null;
					stderr: string;
				};
				assert.equal(out.rc, 0, out.stderr);
				if (process.platform === "darwin") assert.equal(out.blocked, true, "the sandbox must refuse /usr/bin/tty");
				const opened = JSON.parse(out.stderr) as { path?: string; ms: number };
				assert.equal(opened.path, out.expected);
				t.diagnostic(`stdout terminal lookup: ${opened.ms} ms`);
			});
		}
	}
});
