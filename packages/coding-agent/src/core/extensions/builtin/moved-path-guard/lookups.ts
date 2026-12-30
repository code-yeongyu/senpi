import { constants, type Stats } from "node:fs";
import { access, lstat, open, realpath, stat } from "node:fs/promises";
import {
	type FileFacts,
	type LookupAnswers,
	MachineOpError,
	raceSlowLookup,
	type SmallFile,
} from "@code-yeongyu/senpi-machine-ops";
import { RESOLUTION_TIMED_OUT, withResolutionDeadline } from "../../../tools/bounded-realpath.ts";
import { resolveFilesystemPath } from "../../../tools/filesystem-policy.ts";
import { lookupGate } from "./lookup-gate.ts";

/**
 * How long one lookup in this process may take. A call has no limit of its own: a slow disk that answers must not refuse
 * a command because it names many paths (senpi#9549). The helper bounds its lookups itself.
 */
const LOOKUP_DEADLINE_MS = 2000;
/** After a blocked event loop the deadline fires before an answer that is already there is delivered. */
const LATE_ANSWER_MS = 50;

/** The guard compares paths; the exact file identity is only asked by the identity check of machine-ops. */
type GuardOp = Exclude<keyof LookupAnswers, "identity">;

export type Lookup = <Op extends GuardOp>(op: Op, path: string, maxBytes?: number) => Promise<LookupAnswers[Op]>;

/** The lookups of one call's check. `close()` ends the helper process if one was needed. */
export interface CallLookups {
	readonly ask: Lookup;
	close(): void;
}

/** Why a lookup gave no answer, for the refusal of the call. */
export const lookupFailure = (error: unknown): string => {
	if (error instanceof MachineOpError) return error.message;
	const code = (error as { code?: unknown } | null)?.code;
	return `the lookup failed with ${typeof code === "string" ? code : String(error)}`;
};

/** A lookup in this process that did not answer in time. */
export class LookupTimeout extends MachineOpError {}

async function inTime<T>(path: string, answer: Promise<T>): Promise<T> {
	let value = await withResolutionDeadline(answer, LOOKUP_DEADLINE_MS);
	if (value === RESOLUTION_TIMED_OUT) value = await withResolutionDeadline(answer, LATE_ANSWER_MS);
	if (value !== RESOLUTION_TIMED_OUT) return value;
	throw new LookupTimeout(
		"policy_denied",
		`the lookup of ${path} did not finish within ${LOOKUP_DEADLINE_MS / 1000} seconds, and the same call can be sent again`,
	);
}

export const fileFacts = (stats: Stats): FileFacts => ({
	file: stats.isFile(),
	directory: stats.isDirectory(),
	uid: stats.uid,
	mode: stats.mode,
	size: stats.size,
	mtimeMs: stats.mtimeMs,
	ino: stats.ino,
	dev: stats.dev,
});

/**
 * `O_NONBLOCK` makes opening a FIFO return at once instead of waiting for a writer, and `fstat` then rejects it. Where the
 * platform has no `O_NONBLOCK` (Windows), an `lstat` refuses non-regular files before the open.
 */
const OPEN_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

async function readSmall(file: string, maxBytes: number): Promise<SmallFile> {
	if (constants.O_NONBLOCK === undefined) {
		const before = await lstat(file);
		if (!before.isFile()) return { facts: fileFacts(before) };
	}
	const handle = await open(file, OPEN_FLAGS);
	try {
		const stats = await handle.stat();
		if (!stats.isFile() || stats.size > maxBytes) return { facts: fileFacts(stats) };
		const buffer = Buffer.alloc(stats.size);
		const { bytesRead } = await handle.read(buffer, 0, stats.size, 0);
		return { facts: fileFacts(stats), text: buffer.toString("utf8", 0, bytesRead) };
	} finally {
		await handle.close();
	}
}

const HERE: { readonly [Op in GuardOp]: (path: string, maxBytes: number) => Promise<LookupAnswers[Op]> } = {
	canonical: (path) => resolveFilesystemPath(path),
	realpath: (path) => realpath(path),
	access: async (path) => {
		await access(path);
		return true;
	},
	stat: async (path) => fileFacts(await stat(path)),
	lstat: async (path) => fileFacts(await lstat(path)),
	read: readSmall,
};

/**
 * Lookups run in this process, one at a time. When one does not end, this call and the ones after it ask a helper process
 * instead, until it does: a call that names only local paths is still answered while a mount hangs (senpi#9424).
 */
export function createCallLookups(): CallLookups {
	const gate = lookupGate();
	let release: (() => void) | undefined;
	let closed = false;
	return {
		ask: async <Op extends GuardOp>(op: Op, path: string, maxBytes = 0): Promise<LookupAnswers[Op]> => {
			const over = () => new MachineOpError("policy_denied", "the check is over");
			if (closed) throw over();
			const started = await gate.run(path, async () => {
				// Its call may have been refused or stopped while this lookup waited for its place.
				if (closed) throw over();
				return HERE[op](path, maxBytes);
			});
			const askHelper = async (cancelled: () => boolean) => {
				if (closed) throw over();
				const helper = gate.helper();
				release ??= helper.use();
				try {
					return await helper.ask(op, path, maxBytes, () => closed || cancelled());
				} catch (error) {
					// A missing helper is not a missing file. Only the local lookup can still answer.
					if (started && error instanceof MachineOpError && !closed) return started.answer;
					throw error;
				}
			};
			// A busy pool can hold the very first lookup too (senpi#9608). Keep the gate's slot until the local
			// work really ends, but bound both attempts together by the original deadline.
			const answer = started
				? await inTime(path, raceSlowLookup(started.answer, askHelper))
				: await askHelper(() => false);
			if (closed) throw over();
			return answer;
		},
		close: () => {
			closed = true;
			release?.();
		},
	};
}
