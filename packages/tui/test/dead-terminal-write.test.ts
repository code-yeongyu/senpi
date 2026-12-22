import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { ProcessTerminal } from "../src/terminal.ts";

const fixturePath = fileURLToPath(new URL("./fixtures/dead-terminal-write.ts", import.meta.url));

const CLOSED_PTY_DRIVER = [
	"import fcntl, os, pty, select, subprocess, sys, termios, time",
	"runtime, fixture, mode = sys.argv[1], sys.argv[2], sys.argv[3]",
	"master, slave = pty.openpty()",
	"err_r, err_w = os.pipe()",
	"cmd = ['bun', fixture, mode] if runtime == 'bun' else [sys.argv[4], '--import', 'tsx', fixture, mode]",
	"def preexec():",
	"    os.setsid()",
	"    fcntl.ioctl(0, termios.TIOCSCTTY, 0)",
	"env = {**os.environ, 'PI_TUI_KEYBOARD_PROTOCOL': '0'}",
	"proc = subprocess.Popen(cmd, stdin=slave, stdout=slave, stderr=err_w, close_fds=True, preexec_fn=preexec, env=env)",
	"os.close(slave)",
	"os.close(err_w)",
	"buf = bytearray()",
	"deadline = time.monotonic() + 10",
	"while b'READY\\n' not in buf and time.monotonic() < deadline:",
	"    r, _, _ = select.select([err_r, master], [], [], 0.2)",
	"    if master in r:",
	"        try: os.read(master, 4096)",
	"        except OSError: pass",
	"    if err_r in r:",
	"        chunk = os.read(err_r, 4096)",
	"        if not chunk: break",
	"        buf.extend(chunk)",
	"os.close(master)",
	"rc = proc.wait(timeout=10)",
	"while True:",
	"    r, _, _ = select.select([err_r], [], [], 0.1)",
	"    if not r: break",
	"    chunk = os.read(err_r, 4096)",
	"    if not chunk: break",
	"    buf.extend(chunk)",
	"os.close(err_r)",
	"sys.stdout.write(buf.decode('utf-8', 'replace'))",
	"sys.exit(rc)",
].join("\n");

function runClosedPty(runtime: "node" | "bun", mode: "shutdown-title" | "running-title") {
	return spawnSync("python3", ["-c", CLOSED_PTY_DRIVER, runtime, fixturePath, mode, process.execPath], {
		encoding: "utf8",
		timeout: 15_000,
	});
}

function hasBinary(name: string): boolean {
	return spawnSync(name, ["--version"], { encoding: "utf8", timeout: 5_000 }).status === 0;
}

describe("ProcessTerminal dead-terminal write guard (#8006)", () => {
	if (process.platform !== "win32" && hasBinary("python3")) {
		const runtimes: Array<"node" | "bun"> = hasBinary("bun") ? ["node", "bun"] : ["node"];
		for (const runtime of runtimes) {
			for (const mode of ["shutdown-title", "running-title"] as const) {
				it(`survives real closed-PTY EIO during ${mode} on ${runtime}`, () => {
					const result = runClosedPty(runtime, mode);
					assert.equal(
						result.status,
						0,
						`expected exit 0, got ${result.status}\nstdout=${result.stdout}\nstderr=${result.stderr}`,
					);
					assert.match(result.stdout, /CLEAN_EXIT/);
					assert.doesNotMatch(result.stdout, /UNCAUGHT|UNHANDLED|SYNC_THROW/);
				});
			}
		}
	}

	it("swallows synchronous dead-terminal errors in setTitle and rethrows unexpected errors", () => {
		const terminal = new ProcessTerminal();
		const originalWrite = process.stdout.write;
		try {
			for (const err of [
				Object.assign(new Error("EIO: i/o error, write"), { code: "EIO", errno: -5 }),
				Object.assign(new Error("EPIPE: broken pipe, write"), { code: "EPIPE", errno: -32 }),
				Object.assign(new Error("ENOTCONN: socket not connected"), { code: "ENOTCONN" }),
				new Error("write failed with errno: 5"),
				new Error("write failed with errno: 32"),
			]) {
				process.stdout.write = (() => {
					throw err;
				}) as typeof process.stdout.write;
				assert.doesNotThrow(() => terminal.setTitle("shutdown"));
			}

			const unexpected = Object.assign(new Error("EBADF: bad file descriptor, write"), { code: "EBADF" });
			process.stdout.write = (() => {
				throw unexpected;
			}) as typeof process.stdout.write;
			assert.throws(
				() => terminal.setTitle("shutdown"),
				(error: unknown) => error === unexpected,
			);
		} finally {
			process.stdout.write = originalWrite;
		}
	});

	it("preserves EventEmitter propagation for non-dead stdout stream errors", () => {
		const terminal = new ProcessTerminal();
		const originalWrite = process.stdout.write;
		process.stdout.write = (() => true) as typeof process.stdout.write;
		try {
			terminal.setTitle("arm-guard");
			const deadEio = Object.assign(new Error("write EIO"), { code: "EIO" });
			assert.doesNotThrow(() => process.stdout.emit("error", deadEio));

			const unexpected = Object.assign(new Error("EBADF: bad file descriptor"), { code: "EBADF" });
			assert.throws(
				() => process.stdout.emit("error", unexpected),
				(error: unknown) => error === unexpected,
			);
		} finally {
			process.stdout.write = originalWrite;
		}
	});
});
