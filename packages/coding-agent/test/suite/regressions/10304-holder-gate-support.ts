/**
 * senpi#10304: the two reads of `liveSessionHolders()` are the holder records and then the start claim. A holder record
 * that is a FIFO blocks admission's holder-record read after `readdir()` took its snapshot, so the first process can
 * publish its real record and drop its claim while the second process is between those two reads.
 */
import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { mkdir, open, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { encodedSessionId } from "../../../src/core/session-sidecar-store.ts";

const mkfifo = promisify(execFile);
/** Matches the holder-record name pattern (`<digits>.json`); its empty content names no holder. */
const GATE_RECORD = "999999999.json";

export function sessionHoldersDir(file: string, id: string): string {
	return join(dirname(file), "session-holders", encodedSessionId(id));
}

/** Creates the FIFO record whose read holds admission between the holder-record read and the start-claim read. */
export async function placeHolderGate(file: string, id: string): Promise<string> {
	const dir = sessionHoldersDir(file, id);
	await mkdir(dir, { recursive: true });
	const gate = join(dir, GATE_RECORD);
	await mkfifo("mkfifo", [gate]);
	return gate;
}

/**
 * The record read blocks in `open()` until a writer opens the FIFO. Opening it here is the event that the reader is
 * in its holder-record read; removing the name and closing the writer then lets that read finish empty while every
 * later read sees no record, and `releaseFirst` runs in between so the first process publishes its holder record and
 * drops its claim before the second process reads the claim.
 */
export async function passHolderGate(gate: string, releaseFirst: () => Promise<void>): Promise<void> {
	const writer = await open(gate, constants.O_WRONLY);
	try {
		await rm(gate, { force: true });
		await releaseFirst();
	} finally {
		await writer.close();
	}
}
