"""Linux: run after bun run build. Compare warm PTY frame latency on the same machine."""

import json
import math
import os
import pty
import re
import select
import subprocess
import sys
import tempfile
import termios
import time
from pathlib import Path

from pty_snapshot import check_snapshot, reap_group, trial_snapshot

start, end = b"\x1b[?2026h", b"\x1b[?2026l"
now = time.monotonic_ns
ROOT = Path(__file__).resolve().parents[3]


def measure(runtime, mode, smooth, count, *, check_tips=False, startup=None):
    with tempfile.TemporaryDirectory() as tmp, trial_snapshot(tmp, ROOT / "packages/coding-agent") as roots:
        master, slave = pty.openpty()
        termios.tcsetwinsize(slave, (30, 100))
        before = termios.tcgetattr(slave)
        stamp, release = os.pipe()
        ack, go = os.pipe()
        env = {
            k: os.environ[k]
            for k in ("PATH", "TMPDIR", "NODE_COMPILE_CACHE", "BUN_RUNTIME_TRANSPILER_CACHE_PATH")
            if k in os.environ
        }
        env.update(
            HOME=tmp,
            SENPI_CODING_AGENT_DIR=tmp + "/agent",
            TERM="xterm-256color",
            PI_TUI_KEYBOARD_PROTOCOL="1",
            PI_OFFLINE="1",
            PI_TELEMETRY="0",
            SENPI_OMO_LOCAL_UPDATE="0",
        )
        if startup is not None:
            env.update(
                TMPDIR=tmp,
                NODE_COMPILE_CACHE=tmp + "/node-compile-cache",
                BUN_RUNTIME_TRANSPILER_CACHE_PATH=tmp + "/bun-transpiler",
            )
        Path(tmp + "/agent").mkdir()
        settings = {} if smooth else {"smoothStreaming": False}
        if check_tips:
            # The startup header otherwise records a different tip asynchronously.
            settings["quietStartup"] = True
        if settings:
            Path(tmp + "/agent/settings.json").write_text(json.dumps(settings))
        fixture = Path(tmp + "/fixture.ts")
        # The second chunk cannot flush the answer early. Release it only once the first
        # complete synchronized answer frame arrived. The timing signal never hits the tty.
        fixture.write_text(
            """import { fauxProvider, fauxAssistantMessage } from "ROOT/packages/ai/dist/providers/faux.js";
import { read, writeSync } from "node:fs";

export default function (pi) {
    let chunks = 0;
    const faux = fauxProvider({
        api: "pty-local",
        provider: "pty-local",
        models: [{ id: "pty-script", contextWindow: 100000, maxTokens: 4096 }],
        tokenSize: { min: 3, max: 3 },
        schedulerHook: () => {
            if (chunks++ % 2 === 0) {
                writeSync(RELEASE, process.versions.bun ? "b" : "n");
                return;
            }
            return new Promise((resolve, reject) => {
                read(ACK, Buffer.alloc(1), 0, 1, null, (err, len) => {
                    if (err || len !== 1) reject(err ?? new Error("Missing frame acknowledgement"));
                    else resolve();
                });
            });
        },
    });
    faux.setResponses(Array.from({ length: COUNT }, (_, i) =>
        fauxAssistantMessage(String.fromCharCode(0xac00 + i) + "abcdefghijkDONE" + i)
    ));
    pi.registerProvider(faux.provider);
}
""".replace("ROOT", str(ROOT))
            .replace("RELEASE", str(release))
            .replace("ACK", str(ack))
            .replace("COUNT", str(count + 1))
        )
        cli = ROOT / "packages/coding-agent/dist/bundle/cli.js"
        launched = now()
        child = subprocess.Popen(
            [
                runtime,
                cli,
                "--no-context-files",
                "--no-skills",
                "--offline",
                "--approve",
                "--tui-mode",
                mode,
                "--name",
                "visible",
                "--provider",
                "pty-local",
                "--model",
                "pty-script",
                "-e",
                fixture,
            ],
            env=env,
            cwd=tmp,
            stdin=slave,
            stdout=slave,
            stderr=slave,
            start_new_session=True,
            pass_fds=(release, ack),
        )
        os.close(release)
        os.close(ack)
        buf = b""
        raw = bytearray()
        released_at = None

        def frame():
            nonlocal buf, released_at
            # #9254: intermediate frames cannot restart the cold launch budget.
            cold = startup is not None and "echo_ms" not in startup
            deadline = (launched if cold else now()) + 15_000_000_000
            while end not in buf:
                ready = select.select([stamp, master], [], [], max(0, (deadline - now()) / 1e9))[0]
                assert ready, (child.poll(), raw[-500:])
                if stamp in ready:
                    assert released_at is None
                    released_at = now()
                    active_runtime = os.read(stamp, 1)
                    assert active_runtime == runtime[0].encode(), (runtime, child.poll(), raw[-500:])
                if master in ready:
                    data = os.read(master, 65536)
                    buf += data
                    raw.extend(data)
                    del raw[:-500]
            f, _, buf = buf.partition(end)
            assert f.count(start) == 1
            return f.split(start)[1]

        def tips():
            state = Path(tmp, "agent", "state.json")
            return json.loads(state.read_text()).get("tipsHistory", {}) if state.exists() else {}

        samples = []
        try:
            while b"pty-script" not in frame():
                pass
            if startup is not None:
                startup["prompt_ms"] = (now() - launched) / 1e6
            for i in range(count + 1):
                prompt = f"probe{i:03d}".encode()
                os.write(master, prompt)
                while prompt not in frame():
                    pass
                sent = now()
                if startup is not None and i == 0:
                    startup["echo_ms"] = (sent - launched) / 1e6
                    assert startup["echo_ms"] <= 15_000, startup
                    # Linux accounts for I/O by the CLI and its waited-for preparation child.
                    io = Path(f"/proc/{child.pid}/io").read_text().splitlines()
                    startup["write_bytes"] = int(dict(row.split(": ") for row in io)["write_bytes"])
                    check_snapshot(child.pid, roots, cli)
                os.write(master, b"\r")
                glyph = chr(0xAC00 + i).encode()
                answer = glyph + b"abcdefghijkDONE" + str(i).encode()
                seen = []
                while True:
                    payload = frame()
                    at = now()
                    if glyph not in payload:
                        continue
                    part = re.match(rb"[a-zA-Z0-9]*", payload.split(glyph, 1)[1])[0]
                    assert answer.startswith(glyph + part) and (not seen or len(part) >= seen[-1] - 1), (
                        part,
                        seen,
                    )
                    if not seen:
                        assert released_at is not None
                        delta = (at - released_at) / 1e6
                        enter = (at - sent) / 1e6
                        # #9250: hold the primer open. Saving the working tip must not gate the first glyph.
                        if check_tips:
                            assert not tips(), "working tip persisted before the first answer acknowledgement"
                        os.write(go, b"!")
                    seen.append(1 + len(part))
                    if glyph + part == answer:
                        break
                assert len(seen) == 2, seen
                if not smooth:
                    assert seen[0] == 12, seen
                released_at = None
                row = {"ms": delta, "enter": enter, "frames": seen}
                if startup is not None:
                    startup["first_enter_ms"] = enter
                if i:
                    samples.append(row)  # discard the primer
            closing = now()
            os.write(master, b"\x04")
            deadline = now() + 10_000_000_000
            while child.poll() is None:
                assert now() < deadline
                if select.select([master], [], [], 0.1)[0]:
                    os.read(master, 65536)
            assert child.returncode == 0 and termios.tcgetattr(slave) == before
            if startup is not None:
                startup["exit_ms"] = (now() - closing) / 1e6
            if check_tips:
                assert len(tips()) == 1, "working tip history was lost"
            return samples
        finally:
            if child.poll() is None:
                child.kill()
                child.wait()
                reap_group(child.pid)
            for fd in (master, slave, stamp, go):
                os.close(fd)


def p95(rows):
    return sorted(row["ms"] for row in rows)[math.ceil(0.95 * len(rows)) - 1]


if __name__ == "__main__":
    if sys.argv[1:2] == ["--cold"]:
        runtime, mode = sys.argv[2:]
        result = {"runtime": runtime, "mode": mode}
        measure(runtime, mode, True, 0, startup=result)
        print(json.dumps(result))
        sys.exit(0)

    failures = []
    for runtime in ("node", "bun"):
        for mode in ("regular", "fullscreen"):
            for smooth in (False, True):
                measure(runtime, mode, smooth, 0, check_tips=True)
            control = measure(runtime, mode, False, 40)
            default = measure(runtime, mode, True, 40)
            delta = p95(default) - p95(control)
            print(
                json.dumps(
                    {
                        "runtime": runtime,
                        "mode": mode,
                        "p95Default": p95(default),
                        "p95Control": p95(control),
                        "delta": delta,
                        "control": control,
                        "default": default,
                    }
                ),
                flush=True,
            )
            if delta > 16:
                failures.append((runtime, mode, delta))
    if failures:
        raise SystemExit(f"Default first answer is more than a frame behind the control: {failures}")
