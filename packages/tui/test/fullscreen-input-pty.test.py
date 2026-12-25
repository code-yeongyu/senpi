"""POSIX integration test: python3 packages/tui/test/fullscreen-input-pty.test.py"""

import fcntl
import os
from pathlib import Path
import pty
import select
import struct
import subprocess
import termios
import time
import unittest


FIXTURE = Path(__file__).parent / "fixtures" / "fullscreen-input-pty.ts"


def read_until(master, marker):
    deadline = time.monotonic() + 5
    data = bytearray()
    while marker not in data:
        remaining = max(0, deadline - time.monotonic())
        if not select.select([master], [], [], remaining)[0]:
            raise TimeoutError(f"Missing {marker!r} in {bytes(data)!r}")
        data.extend(os.read(master, 65536))
    return data


class FullscreenInput(unittest.TestCase):
    # senpi#9125: a visible prompt in canonical mode consumes Ctrl+D as EOF.
    def test_ctrl_d_at_first_frame(self):
        for runtime in ("node", "bun"):
            with self.subTest(runtime=runtime):
                self.check_first_key(runtime)

    def check_first_key(self, runtime):
        master, slave = pty.openpty()
        gate, release = os.pipe()
        try:
            fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 6, 40, 0, 0))
            before = termios.tcgetattr(slave)
            self.assertTrue(before[3] & termios.ICANON)
            child = subprocess.Popen(
                [runtime, FIXTURE, str(gate)], stdin=slave, stdout=slave, pass_fds=(gate,)
            )
            try:
                frame = read_until(master, b"\x1b[?2026l")
                self.assertIn(b"\x1b[?1049h", frame)
                self.assertIn(b"first prompt", frame)
                self.assertNotIn(b"\x1b[?2004h", frame)
                canonical = termios.tcgetattr(slave)[3] & termios.ICANON
                os.write(master, b"\x04")
                os.write(release, b"!")
                self.assertFalse(canonical, "Ctrl+D sent before raw mode")
                read_until(master, b"\x1b[?1049l")
                self.assertEqual(child.wait(timeout=5), 0)
                self.assertEqual(termios.tcgetattr(slave), before)
            finally:
                if child.poll() is None:
                    child.kill()
                    child.wait()
        finally:
            for fd in (gate, release, slave, master):
                os.close(fd)


if __name__ == "__main__":
    unittest.main()
