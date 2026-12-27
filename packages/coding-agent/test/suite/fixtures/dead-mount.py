"""Runs a command next to a mount that never answers: dead-mount.py <no-server|silent> <dir> <uid> <gid> <command...>

Needs the right to mount, so start it in a mount namespace of its own (unshare). "no-server" is a FUSE mount nobody
serves; "silent" is one whose server completes the handshake, takes every request and never replies.

Prints the first line the command prints and then ends the mount: a process with a lookup on it cannot end before that.
"""

import ctypes
import os
import signal
import struct
import subprocess
import sys

kind, directory, uid, gid, *command = sys.argv[1:]
os.makedirs(directory, exist_ok=True)
device = os.open("/dev/fuse", os.O_RDWR)
options = f"fd={device},rootmode=40000,user_id={uid},group_id={gid},allow_other".encode()
libc = ctypes.CDLL(None, use_errno=True)
if libc.mount(b"dead", directory.encode(), b"fuse", 0, options):
    sys.exit("mount: " + os.strerror(ctypes.get_errno()))
server = os.fork() if kind == "silent" else None
if server == 0:
    FUSE_INIT = 26
    while True:
        request = os.read(device, 1 << 20)
        _, opcode, unique = struct.unpack_from("<IIQ", request)
        if opcode == FUSE_INIT:
            body = struct.pack("<IIIIHHIIHHI", 7, 31, 65536, 0, 12, 10, 65536, 1, 1, 0, 0) + bytes(28)
            os.write(device, struct.pack("<IiQ", 16 + len(body), 0, unique) + body)
as_user = [] if os.getuid() == int(uid) else ["setpriv", f"--reuid={uid}", f"--regid={gid}", "--clear-groups"]
child = subprocess.Popen([*as_user, *command], stdout=subprocess.PIPE, text=True)
print(child.stdout.readline(), end="", flush=True)
if server:
    os.kill(server, signal.SIGKILL)
os.close(device)
child.kill()
child.wait()
