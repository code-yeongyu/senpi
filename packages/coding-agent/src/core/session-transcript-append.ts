import { appendFileSync, closeSync, constants, openSync } from "fs";

/**
 * A flushed transcript's file is gone from its path (senpi#8483). Its writer refuses this append and every later one:
 * recreating the path would leave a file without its `session` header and without the conversation before this point.
 */
export class SessionTranscriptMissingError extends Error {
	readonly code = "session_transcript_missing";
	readonly sessionFile: string;

	constructor(sessionFile: string, options?: { cause?: unknown }) {
		super(`${sessionFile} was removed while its session was writing it; the session will not recreate it`, options);
		this.name = "SessionTranscriptMissingError";
		this.sessionFile = sessionFile;
	}
}

/** Appends to a transcript that must already exist; never creates it (no `O_CREAT`, unlike `appendFileSync`). */
export function appendToExistingTranscript(sessionFile: string, text: string): void {
	let fd: number;
	try {
		fd = openSync(sessionFile, constants.O_WRONLY | constants.O_APPEND);
	} catch (cause) {
		if ((cause as NodeJS.ErrnoException).code === "ENOENT")
			throw new SessionTranscriptMissingError(sessionFile, { cause });
		throw cause;
	}
	try {
		appendFileSync(fd, text);
	} finally {
		closeSync(fd);
	}
}
