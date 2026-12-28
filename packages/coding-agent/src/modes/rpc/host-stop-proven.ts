/**
 * Ending a proven generation for `host stop`: by signal, or, where this process may not send one, by request.
 *
 * macOS lets a process inside a Seatbelt sandbox signal only its own sandbox, so a stop started by one launch of the
 * desktop app could not end a host started by another (senpi#8595). The generation's own directory is writable from both,
 * and it already carries the drain request, so the stop takes the same way there. It is asked only of a supervisor that
 * advertises it, under the very pid just proven: an older one would read the request as a drain, which is not a stop.
 */
import type { HostGenerationPaths } from "./host-daemon-paths.ts";
import { type SignalOutcome, signalProven } from "./host-signal-proof.ts";
import { readDrainWatch, writeDrainRequest } from "./host-stop-intent.ts";

export const SIGNAL_DENIED_DETAIL =
	"the operating system does not let this process signal the host, and the host is too old to take a stop as a request; stop it from where it was started, or let it finish with --drain";

/** `denied`: the system refused the signal and the generation takes no stop request. Nothing was stopped. */
export async function stopProven(
	generation: HostGenerationPaths,
	pid: number,
	reason: string,
	prove: () => Promise<boolean>,
): Promise<SignalOutcome | "denied"> {
	try {
		return await signalProven(pid, "SIGTERM", prove);
	} catch (error: unknown) {
		if (!hasCode(error, "EPERM")) throw error;
	}
	const watch = await readDrainWatch(generation.drainWatchFile);
	if (watch?.pid !== pid || watch.stops !== true) return "denied";
	try {
		await writeDrainRequest(generation.drainRequestFile, {
			sender: { pid: process.pid, kind: "stop" },
			reason,
			stop: true,
		});
		return "sent";
	} catch (error: unknown) {
		// The generation left and released its directory after it was proven.
		if (hasCode(error, "ENOENT")) return "gone";
		throw error;
	}
}

function hasCode(error: unknown, code: string): boolean {
	return error instanceof Error && "code" in error && error.code === code;
}
