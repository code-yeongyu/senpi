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
import { type ExactStartReader, readExactStart } from "../../utils/process-exact-start.ts";
import {
	type DaemonPidFile,
	processIsLive,
	processMatchesPidFile,
	readProcessStartTime,
} from "../../utils/process-identity.ts";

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
	if (!(await processMatchesPidFile(record, startTime).catch(() => false))) return false;
	// Windows records the exact FILETIME, so equal text is the exact proof.
	if (/^\d+$/.test(record.processStartTime))
		return (await startTime(record.pid).catch(() => undefined)) === record.processStartTime;
	const exact = (probes.exactStart ?? readExactStart)(record.pid);
	if (record.exactStart !== undefined && exact !== undefined) return record.exactStart === exact;
	// A record of an older build, or a runtime that cannot read the stamp (Node on macOS).
	return (probes.writesLog ?? writesLog)(record.pid, log);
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
		const actual = await stat(await errorOutputOf(pid));
		return expected.isFile() && expected.dev === actual.dev && expected.ino === actual.ino;
	} catch {
		return false;
	}
}

async function errorOutputOf(pid: number): Promise<string> {
	if (process.platform === "linux") return `/proc/${pid}/fd/2`;
	if (process.platform !== "darwin") throw new Error("no reader for the open files of a process");
	const { stdout } = await promisify(execFile)("/usr/sbin/lsof", ["-w", "-a", "-p", String(pid), "-d", "2", "-Fn"], {
		timeout: 5_000,
	});
	const name = /^n(\/.*)$/m.exec(stdout)?.[1];
	if (name === undefined) throw new Error(`pid ${pid} has no file as its error output`);
	return name;
}
