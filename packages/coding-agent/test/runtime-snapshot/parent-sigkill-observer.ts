import { spawnSync } from "node:child_process";

/** How the prepare child ended after its parent was killed, as the kernel reported it to the observer. */
export interface ParentSigkillTrial {
	/** The signal that ended the child, 0 when it exited by itself. */
	readonly childSignal: number;
	readonly childExitCode: number | null;
	/** The child was still running when the hang guard expired; only then does the observer end it itself. */
	readonly survived: boolean;
}

// The observer is the orphaned child's subreaper, so waitpid gives it the child's exact ending. It kills only the
// parent, and once that is dead and reaped says so on the child's socket: what a child does on that message comes after
// the parent's death. HANG_GUARD_S separates "ended with its parent" from "outlived it" and is no
// latency limit: an unbound child never ends.
const OBSERVER_SOURCE = `
import ctypes, json, os, signal, socket, subprocess, sys
HANG_GUARD_S = 10.0
assert ctypes.CDLL(None).prctl(36, 1, 0, 0, 0) == 0  # PR_SET_CHILD_SUBREAPER
runtime, parent_entry, child_entry, sock_path = sys.argv[1:5]
srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
srv.bind(sock_path)
srv.listen(1)
srv.settimeout(HANG_GUARD_S)
parent = subprocess.Popen([runtime, parent_entry, child_entry], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL)
try:
    conn, _ = srv.accept()
    child_pid = int(conn.makefile("r").readline())
finally:
    parent.kill()
    parent.wait()
try:
    conn.sendall(b"parent gone")
except OSError:
    pass  # the child may already have ended

def on_alarm(_sig, _frame):
    raise TimeoutError()

signal.signal(signal.SIGALRM, on_alarm)
signal.setitimer(signal.ITIMER_REAL, HANG_GUARD_S)
survived = False
try:
    _, status = os.waitpid(child_pid, 0)
    signal.setitimer(signal.ITIMER_REAL, 0)
except TimeoutError:
    survived = True
    os.kill(child_pid, signal.SIGKILL)
    _, status = os.waitpid(child_pid, 0)
print(json.dumps({
    "childSignal": os.WTERMSIG(status) if os.WIFSIGNALED(status) else 0,
    "childExitCode": os.WEXITSTATUS(status) if os.WIFEXITED(status) else None,
    "survived": survived,
}))
`;

/** Runs `parentEntry` with `childEntry`, SIGKILLs the parent once the child has sent its pid, and awaits the child. */
export function runParentSigkillTrial(options: {
	readonly runtime: "node" | "bun";
	readonly parentEntry: string;
	readonly childEntry: string;
	readonly socketPath: string;
	readonly env?: NodeJS.ProcessEnv;
}): ParentSigkillTrial {
	const { runtime, parentEntry, childEntry, socketPath } = options;
	const res = spawnSync("python3", ["-c", OBSERVER_SOURCE, runtime, parentEntry, childEntry, socketPath], {
		env: { ...process.env, ...options.env },
		encoding: "utf8",
		timeout: 25_000,
	});
	if (res.status !== 0) throw new Error(`parent SIGKILL trial failed (rc=${res.status}): ${res.stderr}`);
	return JSON.parse(res.stdout.trim()) as ParentSigkillTrial;
}
