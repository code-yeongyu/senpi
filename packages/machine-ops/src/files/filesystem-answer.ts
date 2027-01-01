import type { FileHandle } from "node:fs/promises";
import { open } from "node:fs/promises";
import { MachineOpError } from "../errors.ts";
import { RESOLUTION_TIMED_OUT, withResolutionDeadline } from "./bounded-realpath.ts";

/** How long a filesystem lookup (open, stat, access, readdir, mkdir) may go unanswered before its call fails. */
export const FILESYSTEM_ANSWER_DEADLINE_MS = 5000;

/** A lookup the filesystem did not answer within {@link FILESYSTEM_ANSWER_DEADLINE_MS}; the call was abandoned. */
export class FilesystemNotAnsweringError extends MachineOpError {
	readonly path: string;
	constructor(path: string, deadlineMs: number) {
		super(
			"io_error",
			`${path}: the filesystem did not answer within ${deadlineMs / 1000} s, so the call was abandoned (the OS holds lookups in a privacy-protected folder awaiting access approval, or on a stalled mount)`,
		);
		this.name = "FilesystemNotAnsweringError";
		this.path = path;
	}
}

/**
 * Settle with `lookup`, or reject once `signal` aborts or the filesystem has not answered within the deadline
 * (senpi#6736). The OS can hold a lookup instead of answering it: a macOS privacy prompt nobody answers, a stalled
 * network mount. Such a call keeps its filesystem-pool thread until the OS answers and cannot be cancelled, so the
 * caller is released and the lookup is left with a handler attached; `releaseLate` disposes of an answer that arrives
 * after that (a late file handle is closed).
 */
export async function filesystemAnswer<T>(
	lookup: Promise<T>,
	path: string,
	signal?: AbortSignal,
	releaseLate?: (late: T) => unknown,
	deadlineMs: number = FILESYSTEM_ANSWER_DEADLINE_MS,
): Promise<T> {
	if (signal?.aborted) {
		abandon(lookup, releaseLate);
		throw new MachineOpError("aborted", "Operation aborted", { cause: signal.reason });
	}
	const ABORTED = Symbol("aborted");
	let onAbort: (() => void) | undefined;
	const aborted = new Promise<typeof ABORTED>((resolve) => {
		onAbort = () => resolve(ABORTED);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
	try {
		const answer = await Promise.race([withResolutionDeadline(lookup, deadlineMs), aborted]);
		if (answer === ABORTED) {
			abandon(lookup, releaseLate);
			throw new MachineOpError("aborted", "Operation aborted", { cause: signal?.reason });
		}
		if (answer === RESOLUTION_TIMED_OUT) {
			abandon(lookup, releaseLate);
			throw new FilesystemNotAnsweringError(path, deadlineMs);
		}
		return answer;
	} finally {
		if (onAbort !== undefined) signal?.removeEventListener("abort", onAbort);
	}
}

function abandon<T>(lookup: Promise<T>, releaseLate: ((late: T) => unknown) | undefined): void {
	lookup.then(
		(late) => {
			if (releaseLate !== undefined) void Promise.resolve(releaseLate(late)).catch(() => undefined);
		},
		() => undefined,
	);
}

/** `open`, bounded by {@link filesystemAnswer}; a handle the filesystem hands over after the call gave up is closed. */
export function openAnswered(
	path: string,
	flags: string | number,
	mode?: number,
	signal?: AbortSignal,
): Promise<FileHandle> {
	return filesystemAnswer(open(path, flags, mode), path, signal, (late) => late.close());
}
