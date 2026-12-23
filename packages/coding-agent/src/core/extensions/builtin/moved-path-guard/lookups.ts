import { constants, type Stats } from "node:fs";
import { access, lstat, open, realpath, stat } from "node:fs/promises";
import { type FileFacts, type LookupAnswers, MachineOpError, type SmallFile } from "@code-yeongyu/senpi-machine-ops";
import { resolveFilesystemPath } from "../../../tools/filesystem-policy.ts";
import { lookupGate } from "./lookup-gate.ts";

export type Lookup = <Op extends keyof LookupAnswers>(
	op: Op,
	path: string,
	maxBytes?: number,
) => Promise<LookupAnswers[Op]>;

/** The lookups of one call's check. `close()` ends the helper process if one was needed. */
export interface CallLookups {
	readonly ask: Lookup;
	/** The path of the oldest lookup without an answer. Lookups run in order, so it is the one the others wait for. */
	waitsFor(): string | undefined;
	close(): void;
}

/** Why a lookup gave no answer, for the refusal of the call. */
export const lookupFailure = (error: unknown): string => {
	if (error instanceof MachineOpError) return error.message;
	const code = (error as { code?: unknown } | null)?.code;
	return `the lookup failed with ${typeof code === "string" ? code : String(error)}`;
};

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

const HERE: { readonly [Op in keyof LookupAnswers]: (path: string, maxBytes: number) => Promise<LookupAnswers[Op]> } = {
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
	const unanswered = new Set<{ readonly path: string }>();
	const run = async <Op extends keyof LookupAnswers>(
		op: Op,
		path: string,
		maxBytes: number,
	): Promise<LookupAnswers[Op]> => {
		const started = await gate.run(path, () => HERE[op](path, maxBytes));
		if (started) return started.answer;
		if (!closed) release ??= gate.helper().use();
		return gate.helper().ask(op, path, maxBytes, () => closed);
	};
	return {
		ask: async <Op extends keyof LookupAnswers>(op: Op, path: string, maxBytes = 0): Promise<LookupAnswers[Op]> => {
			const asked = { path };
			unanswered.add(asked);
			try {
				return await run(op, path, maxBytes);
			} finally {
				unanswered.delete(asked);
			}
		},
		waitsFor: () => unanswered.values().next().value?.path,
		close: () => {
			closed = true;
			release?.();
		},
	};
}
