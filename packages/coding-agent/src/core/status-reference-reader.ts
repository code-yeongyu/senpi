import { ConfigReferenceError, type ConfigReferenceReason } from "@earendil-works/pi-ai/utils/config-reference";
import { hasFunctions, realmRegistry } from "@earendil-works/pi-realm-registry";
import {
	type ConfigReferenceFileReader,
	configReferencePath,
	readConfigReferenceFile,
} from "./config-reference-file.ts";
import { FILE_STORAGE_SYNC_LOCK_BUDGET_MS } from "./lockfile-policy.ts";

/** A read that hangs keeps its file thread, and Node has four for the whole process: status answers risk two of them. */
const MAX_READS = 2;

/** `auth check` asks about one provider and nothing polls it, so a share that is slow on first access may take longer. */
export const AUTH_CHECK_FILE_WAIT_MS = 10_000;

/** Plain data, because a poll may join a read that another engine copy in the realm started. */
type ReadOutcome = { readonly text: string } | { readonly reason: ConfigReferenceReason };
type StatusOutcome = ReadOutcome | { readonly stalled: "timed-out" | "not-checked" };

interface StatusReadGate {
	/**
	 * The outcome of the one read of `path` in flight, queued when none exists; `{ stalled }` once that wait exceeds
	 * `waitMs` from its start or passes `deadline`, distinguishing whether the read ever started.
	 */
	outcome(
		path: string,
		read: () => Promise<ReadOutcome>,
		waitMs: number,
		deadline: number,
	): Promise<StatusOutcome>;
}

/**
 * Like the moved-path guard's lookup gate, a place is given back only when its read really ends, not when its callers
 * stop waiting. The outcome is dropped at that moment, so the next status answer reads the file anew.
 */
function createStatusReadGate(): StatusReadGate {
	const reads = new Map<
		string,
		{
			queued: boolean;
			startedAt: number | undefined;
			readonly queuedWindows: Map<number, number>;
			readonly outcome: Promise<ReadOutcome>;
		}
	>();
	const waiting: Array<{ readonly start: () => void; readonly markStarted: () => void }> = [];
	let running = 0;
	const startNext = (): void => {
		if (running >= MAX_READS) return;
		const next = waiting.shift();
		if (next === undefined) return;
		running++;
		next.markStarted();
		next.start();
	};
	const join = (path: string, read: () => Promise<ReadOutcome>) => {
		const inFlight = reads.get(path);
		if (inFlight !== undefined) return inFlight;
		let start!: () => void;
		const gate = new Promise<void>((resolve) => {
			start = resolve;
		});
		const entry = {
			queued: false,
			startedAt: undefined as number | undefined,
			queuedWindows: new Map<number, number>(),
			outcome: gate.then(read),
		};
		waiting.push({
			start,
			markStarted: () => {
				entry.startedAt = performance.now();
			},
		});
		reads.set(path, entry);
		const end = (): void => {
			reads.delete(path);
			running--;
			startNext();
		};
		entry.outcome.then(end, end);
		startNext();
		entry.queued = entry.startedAt === undefined;
		return entry;
	};
	return {
		outcome: (path, read, waitMs, deadline) => {
			const entry = join(path, read);
			let until: number;
			if (entry.startedAt !== undefined) {
				until = Math.min(deadline, entry.startedAt + waitMs);
			} else {
				let windowEnd = entry.queuedWindows.get(waitMs);
				if (windowEnd === undefined) {
					windowEnd = deadline;
					entry.queuedWindows.set(waitMs, windowEnd);
				}
				until = Math.min(deadline, windowEnd);
			}
			const stalled = (): { readonly stalled: "timed-out" | "not-checked" } => ({
				// Report timed-out if the read started immediately without queueing, or after a queued read had a full `waitMs`.
				stalled:
					!entry.queued || (entry.startedAt !== undefined && entry.startedAt + waitMs <= until)
						? "timed-out"
						: "not-checked",
			});
			const left = until - performance.now();
			if (left <= 0) return Promise.resolve(stalled());
			return new Promise((resolve, reject) => {
				const limit = setTimeout(() => resolve(stalled()), left);
				entry.outcome.then(resolve, reject).finally(() => clearTimeout(limit));
			});
		},
	};
}

const statusReadGate = (): StatusReadGate =>
	realmRegistry(
		"@code-yeongyu/senpi/status-reference-reads/v2",
		createStatusReadGate,
		(value): value is StatusReadGate => hasFunctions(value, ["outcome"]),
	);

/** The file did not answer in time. Nothing refused it, so this is no `ConfigReferenceReason`. */
export class ReferenceCheckTimeoutError extends Error {
	constructor(field: string) {
		super(`${field}: configuration reference could not be checked in time`);
		this.name = "ReferenceCheckTimeoutError";
	}
}

/** The file did not get a full status-read check because status-read slots were occupied when it arrived. */
export class ReferenceCheckNotStartedError extends Error {
	constructor(field: string) {
		super(`${field}: configuration reference check did not start because status read slots are full`);
		this.name = "ReferenceCheckNotStartedError";
	}
}

/**
 * Reads the files of one reference for a status answer, by default in the time that answer already allows a locked
 * auth.json.
 * A request still reads with `readConfigReferenceFile` and waits for its file.
 */
export function createStatusReferenceReader(waitMs = FILE_STORAGE_SYNC_LOCK_BUDGET_MS): ConfigReferenceFileReader {
	let deadline: number | undefined;
	return async (input) => {
		deadline ??= performance.now() + waitMs;
		const read = async (): Promise<ReadOutcome> => {
			try {
				return { text: await readConfigReferenceFile(input) };
			} catch (error) {
				if (error instanceof ConfigReferenceError) return { reason: error.reason };
				throw error;
			}
		};
		const outcome = await statusReadGate().outcome(configReferencePath(input), read, waitMs, deadline);
		if ("stalled" in outcome) {
			if (outcome.stalled === "not-checked") throw new ReferenceCheckNotStartedError(input.field);
			throw new ReferenceCheckTimeoutError(input.field);
		}
		if ("reason" in outcome) throw new ConfigReferenceError(input.field, input.reference, outcome.reason);
		return outcome.text;
	};
}
