"""Linux foreground job control: python3 packages/coding-agent/test/interactive-signals-pty.test.py -v"""

import fcntl
from functools import partial
import os
from pathlib import Path
import pty
import re
import select
import signal
import subprocess
import sys
import tempfile
import termios
import time
import unittest


ROOT = Path(__file__).resolve().parents[3]
CLI = ROOT / "packages/coding-agent/src/cli-main.ts"


def foreground(ignore_ttou):
    os.setpgrp()
    signal.signal(signal.SIGTTOU, signal.SIG_IGN)
    os.tcsetpgrp(0, os.getpgrp())
    if not ignore_ttou:
        signal.signal(signal.SIGTTOU, signal.SIG_DFL)


# senpi#9202 and senpi#2492: interrupt, suspend and background continue on a real tty.
class ForegroundJob(unittest.TestCase):
    def test_terminal_ownership(self):
        # Each observer needs its own session so SIGTSTP can stop a non-orphan job.
        for runtime in ("node", "bun"):
            for mode in ("regular", "fullscreen"):
                for event in ("SIGINT", "SIGTERM", "SIGTSTP", "bg", "bg-ignore"):
                    with self.subTest(runtime=runtime, mode=mode, event=event):
                        result = subprocess.run(
                            [sys.executable, __file__, runtime, mode, event], capture_output=True, text=True
                        )
                        self.assertEqual(result.returncode, 0, result.stderr)

    def observe(self, runtime, mode, event):
        os.setsid()
        master, slave = pty.openpty()
        termios.tcsetwinsize(slave, (30, 100))
        before = termios.tcgetattr(slave)
        fcntl.ioctl(slave, termios.TIOCSCTTY, 0)
        wake, notify = os.pipe2(os.O_NONBLOCK)
        signal.set_wakeup_fd(notify)
        signal.signal(signal.SIGCHLD, lambda *_: None)
        output = bytearray()
        command = [runtime]
        if runtime == "node":
            command.extend(["--import", ROOT / "node_modules/tsx/dist/loader.mjs"])
        command.extend(
            [
                CLI,
                "--no-context-files",
                "--no-skills",
                "--no-extensions",
                "--offline",
                "--approve",
                "--tui-mode",
                mode,
            ]
        )
        with tempfile.TemporaryDirectory() as home:
            env = {
                k: os.environ[k]
                for k in ("PATH", "TMPDIR", "NODE_COMPILE_CACHE", "BUN_RUNTIME_TRANSPILER_CACHE_PATH")
                if k in os.environ
            }
            env.update(
                HOME=home,
                TERM="xterm-256color",
                TSX_TSCONFIG_PATH=str(ROOT / "tsconfig.json"),
                SENPI_CODING_AGENT_DIR=str(Path(home) / "agent"),
                PI_TUI_KEYBOARD_PROTOCOL="1",
                PI_OFFLINE="1",
                PI_TELEMETRY="0",
                SENPI_OMO_LOCAL_UPDATE="0",
            )
            child = subprocess.Popen(
                command,
                stdin=slave,
                stdout=slave,
                stderr=slave,
                env=env,
                cwd=home,
                preexec_fn=partial(foreground, event == "bg-ignore"),
            )

            def wait(marker=None, *, background=False):
                start = len(output)
                deadline = time.monotonic() + 15
                while True:
                    ready, _, _ = select.select([master, wake], [], [], max(0, deadline - time.monotonic()))
                    self.assertTrue(
                        ready, f"timed out waiting for {marker!r}, output={output[start : start + 120]!r}"
                    )
                    if wake in ready:
                        os.read(wake, 4096)
                    if master in ready:
                        output.extend(os.read(master, 65536))
                        if background and re.search(rb"\x1b\[>\d+u", output[start:]):
                            flags = termios.tcgetattr(slave)[3]
                            self.fail(f"background Kitty push; canonical={bool(flags & termios.ICANON)}, echo={bool(flags & termios.ECHO)}")
                    pid, status = os.waitpid(child.pid, os.WNOHANG | os.WUNTRACED)
                    if pid:
                        while select.select([master], [], [], 0)[0]:
                            output.extend(os.read(master, 65536))
                        if not os.WIFSTOPPED(status):
                            child.returncode = os.waitstatus_to_exitcode(status)
                        self.assertIsNone(marker, f"job ended before {marker!r}")
                        return status
                    if marker and marker in output[start:]:
                        return

            def restored(starts):
                self.assertEqual(termios.tcgetattr(slave), before)
                self.assertEqual(output.count(b"\x1b[?2004h"), starts)
                self.assertEqual(len(re.findall(rb"\x1b\[>\d+u", output)), starts)
                self.assertEqual(output.count(b"\x1b[<u"), starts)
                modes = dict(re.findall(rb"\x1b\[\?(\d+)([hl])", output))
                self.assertEqual(modes[b"25"], b"h")
                self.assertEqual(modes[b"2004"], b"l")
                self.assertEqual(modes[b"2026"], b"l")
                for key in (b"1000", b"1002", b"1003", b"1006"):
                    self.assertEqual(modes.get(key, b"l"), b"l")
                self.assertEqual(modes.get(b"7", b"h"), b"h")
                self.assertEqual(modes.get(b"1004", b"l"), b"l")
                for direction in (b"h", b"l"):
                    self.assertEqual(
                        output.count(b"\x1b[?1049" + direction), starts if mode == "fullscreen" else 0
                    )

            try:
                wait(b"No models available")
                os.write(master, b"SIGPROBE")
                wait(b"SIGPROBE")
                if event.startswith("bg"):
                    os.write(master, b"\x1a")  # Ctrl+Z through the editor, not a signal
                else:
                    os.kill(child.pid, getattr(signal, event))
                status = wait()
                restored(1)
                if event in ("SIGTSTP", "bg", "bg-ignore"):
                    self.assertTrue(os.WIFSTOPPED(status))
                    self.assertEqual(os.WSTOPSIG(status), signal.SIGTSTP)
                    if event.startswith("bg"):
                        signal.signal(signal.SIGTTOU, signal.SIG_IGN)
                        os.tcsetpgrp(slave, os.getpgrp())
                        offset = len(output)
                        os.kill(child.pid, signal.SIGCONT)
                        status = wait(background=True)
                        self.assertEqual(output[offset:], b"", "background job wrote to shell")
                        restored(1)
                        self.assertTrue(os.WIFSTOPPED(status))
                        self.assertEqual(os.WSTOPSIG(status), signal.SIGTSTP)
                        os.write(master, b"shell input\n")
                        self.assertTrue(select.select([slave], [], [], 2)[0])
                        self.assertEqual(os.read(slave, 128), b"shell input\n")
                        os.tcsetpgrp(slave, child.pid)
                    resumed = len(output)
                    termios.tcsetwinsize(slave, (25, 90))
                    os.kill(child.pid, signal.SIGCONT)
                    # Send input at the first paste-enable byte sequence, without waiting for a redraw.
                    wait(b"\x1b[?2004h")
                    os.write(master, b"RESUMED")
                    wait(b"RESUMED")
                    self.assertIn(b"SIGPROBE", output[resumed:])
                    self.assertFalse(termios.tcgetattr(slave)[3] & (termios.ICANON | termios.ECHO))
                    if mode == "fullscreen":
                        self.assertIn(b"\x1b[25;1H", output[resumed:])
                    os.write(master, b"\x03\x04")
                    wait()
                    restored(2)
                self.assertEqual(child.returncode, 130 if event == "SIGINT" else 0)
            finally:
                if child.returncode is None:
                    child.kill()
                    child.wait()
                signal.set_wakeup_fd(-1)
                signal.signal(signal.SIGHUP, signal.SIG_IGN)
                for fd in (master, slave, wake, notify):
                    os.close(fd)


if __name__ == "__main__":
    if len(sys.argv) == 4:
        ForegroundJob().observe(*sys.argv[1:])
    else:
        unittest.main()
