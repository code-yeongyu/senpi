/**
 * The proof a host's record needs before anything is sent to the pid it names (senpi#9845).
 *
 * Reading a record tolerates a start time that is off by a few seconds. A signal does not: another process may wear the
 * pid by now and may have started close to the host. So the proof here is exact, and it is taken again right before
 * the signal, because probes of a busy endpoint can take seconds.
 */
import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import { promisify } from "node:util";
import { type ExactStartReader, matchesExactStart } from "../../utils/process-start-identity.ts";
import {
	type DaemonPidFile,
	processIsLive,
	processIsRunning,
	processMatchesPidFile,
	readProcessStartTime,
} from "../../utils/process-identity.ts";

const START_TIME_READS = 5;

export interface SignalProofProbes {
	readonly startTime?: (pid: number) => Promise<string | undefined>;
	readonly exactStart?: ExactStartReader;
	readonly writesLog?: (pid: number, log: string) => Promise<boolean>;
}

/** What became of a signal: `gone` when the process had left, `unproven` when it is not provably the host. */
export type SignalOutcome = "sent" | "gone" | "unproven";

/** `log` is the endpoint's own log, the evidence for a record without a start stamp. */
export async function provesHost(record: DaemonPidFile, log: string, probes: SignalProofProbes = {}): Promise<boolean> {
	const startTime = probes.startTime ?? readProcessStartTime;
	if (record.processStartTime === null) return false;
	const exact = matchesExactStart(record, probes.exactStart);
	if (exact !== undefined) return exact && processIsRunning(record.pid);
	// Windows records the exact FILETIME, so equal text is the exact proof.
	if (/^\d+$/.test(record.processStartTime)) return hasStartTime(record.pid, record.processStartTime, startTime);
	// A record of an older build, or a runtime that cannot read the stamp (Node on macOS).
	if (!(await processMatchesPidFile(record, startTime).catch(() => false))) return false;
	return (probes.writesLog ?? writesLog)(record.pid, log);
}

/** A failed read of a live process is no answer, so it is repeated within a bound. */
async function hasStartTime(
	pid: number,
	recorded: string,
	startTime: (pid: number) => Promise<string | undefined>,
): Promise<boolean> {
	for (let attempt = 0; attempt < START_TIME_READS; attempt++) {
		const observed = await startTime(pid).catch(() => undefined);
		if (observed !== undefined) return observed === recorded;
		if (!processIsLive(pid)) return false;
	}
	return false;
}

/** Takes the proof and signals at once. Nothing is sent to a process that is not provably the host. */
export async function signalProven(
	pid: number,
	signal: NodeJS.Signals,
	prove: () => Promise<boolean>,
): Promise<SignalOutcome> {
	if (!processIsLive(pid)) return "gone";
	if (!(await prove())) return processIsLive(pid) ? "unproven" : "gone";
	try {
		process.kill(pid, signal);
		return "sent";
	} catch (error: unknown) {
		if (error instanceof Error && "code" in error && error.code === "ESRCH") return "gone";
		throw error;
	}
}

/**
 * Whether the error output of `pid` is the log of this endpoint: every build starts a host with it, and it stays open
 * for the life of the host. A command line would not do, because a host under Node overwrites its own (`process.title`).
 */
async function writesLog(pid: number, log: string): Promise<boolean> {
	try {
		const expected = await stat(log);
		const actual = await errorOutputOf(pid);
		return expected.isFile() && actual.dev === expected.dev && actual.ino === expected.ino;
	} catch {
		return false;
	}
}

async function errorOutputOf(pid: number): Promise<{ readonly dev: number; readonly ino: number }> {
	if (process.platform === "linux") return stat(`/proc/${pid}/fd/2`);
	if (process.platform !== "darwin") throw new Error("no reader for the open files of a process");
	// Device and inode, not the name: without a UTF-8 locale `lsof` escapes every other letter of a path.
	const args = ["-w", "-a", "-p", String(pid), "-d", "2", "-FDi"];
	const { stdout } = await promisify(execFile)("/usr/sbin/lsof", args, { timeout: 5_000 });
	const dev = /^D(0x[0-9a-f]+)$/m.exec(stdout)?.[1];
	const ino = /^i(\d+)$/m.exec(stdout)?.[1];
	if (dev === undefined || ino === undefined) throw new Error(`pid ${pid} has no file as its error output`);
	return { dev: Number(dev), ino: Number(ino) };
}
