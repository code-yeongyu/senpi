/**
 * The proof a host's record needs before anything is sent to the pid it names (senpi#9845).
 *
 * Reading a record tolerates a start time that is off by a few seconds. A signal does not: another process may wear the
 * pid by now and may have started close to the host. So the proof here is exact, and it is taken again right before
 * the signal, because probes of a busy endpoint can take seconds.
 */
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { type ExactStartReader, readExactStart } from "../../utils/process-exact-start.ts";
import {
	type DaemonPidFile,
	processIsLive,
	processMatchesPidFile,
	readProcessStartTime,
} from "../../utils/process-identity.ts";
import { sameEndpoint } from "./host-endpoint-names.ts";

export interface SignalProofProbes {
	readonly startTime?: (pid: number) => Promise<string | undefined>;
	readonly exactStart?: ExactStartReader;
	readonly commandLine?: (pid: number) => Promise<string | undefined>;
}

/** What became of a signal: `gone` when the process had left, `unproven` when it is not provably the host. */
export type SignalOutcome = "sent" | "gone" | "unproven";

export async function provesHost(
	record: DaemonPidFile,
	socket: string | undefined,
	probes: SignalProofProbes = {},
): Promise<boolean> {
	const startTime = probes.startTime ?? readProcessStartTime;
	if (record.processStartTime === null) return false;
	if (!(await processMatchesPidFile(record, startTime).catch(() => false))) return false;
	// Windows records the exact FILETIME, so equal text is the exact proof.
	if (/^\d+$/.test(record.processStartTime))
		return (await startTime(record.pid).catch(() => undefined)) === record.processStartTime;
	const exact = (probes.exactStart ?? readExactStart)(record.pid);
	if (record.exactStart !== undefined && exact !== undefined) return record.exactStart === exact;
	// A record of an older build, or a runtime that cannot read the stamp: the process has to be a host of this endpoint.
	const commandLine = await (probes.commandLine ?? readCommandLine)(record.pid);
	return socket !== undefined && commandLine !== undefined && namesHostOf(commandLine, socket);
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
 * Whether a command line, its arguments joined by single spaces, is the process a record of `socket` names: the
 * supervisor of its host, or, from before there was one, the host itself.
 */
export function namesHostOf(commandLine: string, socket: string): boolean {
	const named =
		/\s--internal-rpc-host-supervisor\s(?:.*\s)?--socket (.+)$/.exec(commandLine)?.[1] ??
		/\s--multi-session\s(?:.*\s)?--listen (?:unix:(?:\/\/)?)?(.+)$/.exec(commandLine)?.[1];
	if (named === undefined) return false;
	// A path may hold spaces, so every end that leaves whole arguments is tried.
	const parts = named.split(" ");
	return parts.some((_, index) => sameEndpoint(parts.slice(0, index + 1).join(" "), socket));
}

async function readCommandLine(pid: number): Promise<string | undefined> {
	if (process.platform === "linux")
		return readFile(`/proc/${pid}/cmdline`, "utf8").then(
			(text) => text.split("\0").filter(Boolean).join(" "),
			() => undefined,
		);
	if (process.platform !== "darwin") return undefined;
	return new Promise((resolve) => {
		execFile("ps", ["-ww", "-o", "command=", "-p", String(pid)], { timeout: 5_000 }, (error, stdout) =>
			resolve(error === null ? stdout.trim() : undefined),
		).once("error", () => resolve(undefined));
	});
}
