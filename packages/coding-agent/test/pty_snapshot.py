"""Linux-only built CLI fixture: own the entire process group and just this trial's snapshot."""

import ctypes
import hashlib
import json
import os
import re
import shutil
import signal
import time
from contextlib import contextmanager
from pathlib import Path


@contextmanager
def trial_snapshot(tmp, package):
    # Orphans from a broken launch must never race TemporaryDirectory cleanup.
    assert ctypes.CDLL(None).prctl(36, 1, 0, 0, 0) == 0  # PR_SET_CHILD_SUBREAPER
    agent = Path(tmp, "agent").resolve()
    registry = package.parent / f".senpi-runtime-{os.getuid()}" / "snapshots"
    build = json.loads((package / "dist/bundle/runtime-manifest.json").read_text())["buildId"]
    assert re.fullmatch(r"[a-zA-Z0-9_-]+", build)
    key = hashlib.sha256(os.fsencode(package) + b"\0" + os.fsencode(agent)).hexdigest()[:12]
    name = f"{build}-{key}"
    assert Path(name).name == name and not (registry / name).exists()
    try:
        yield (agent / "runtime", registry)
    finally:
        # No registry-wide deletion: other lanes and real sessions can share this installation.
        for path in (registry / name, registry / f".build-{name}", *registry.glob(f".tmp-{name}-*")):
            if path.is_dir():
                # Like registry.ts, unpublish under the registry lock before deleting the marker.
                lock = registry / ".lock"
                deadline = time.monotonic() + 5
                while True:
                    try:
                        lock.mkdir()
                        break
                    except FileExistsError:
                        assert time.monotonic() < deadline
                        os.sched_yield()
                try:
                    trash = path.rename(registry / f".trash-{path.name}-{os.getpid()}")
                finally:
                    lock.rmdir()
                shutil.rmtree(trash)


def reap_group(pid):
    try:
        os.killpg(pid, signal.SIGKILL)
    except ProcessLookupError:
        pass
    try:
        while True:
            os.waitpid(-pid, 0)
    except ChildProcessError:
        pass


def check_snapshot(pid, roots, cli):
    claims = [f for root in roots for f in root.glob(f"*/claims/{pid}")]
    assert len(claims) == 1, claims
    snapshot = claims[0].parents[1]
    assert (snapshot / "runtime-snapshot.json").is_file()
    assert (snapshot / "node_modules").is_dir()
    assert snapshot.stat().st_dev == cli.stat().st_dev, "cross-device snapshot copy"
