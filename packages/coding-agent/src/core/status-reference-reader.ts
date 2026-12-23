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

interface StatusReadGate {
	/**
	 * The outcome of the one read of `path` in flight, started when there is none; undefined once that read is `waitMs`
	 * old or `deadline` has passed.
	 */
	outcome(
		path: string,
		read: () => Promise<ReadOutcome>,
		waitMs: number,
		deadline: number,
	): Promise<ReadOutcome | undefined>;
}

/**
 * Like the moved-path guard's lookup gate, a place is given back only when its read really ends, not when its callers
 * stop waiting. The outcome is dropped at that moment, so the next status answer reads the file anew.
 */
function createStatusReadGate(): StatusReadGate {
	const reads = new Map<string, { readonly since: number; readonly outcome: Promise<ReadOutcome> }>();
	const waiting: Array<() => void> = [];
	let running = 0;
	const startNext = (): void => {
		if (running >= MAX_READS) return;
		const start = waiting.shift();
		if (start === undefined) return;
		running++;
		start();
	};
	const join = (path: string, read: () => Promise<ReadOutcome>) => {
		const inFlight = reads.get(path);
		if (inFlight !== undefined) return inFlight;
		const outcome = new Promise<void>((start) => waiting.push(start)).then(read);
		const entry = { since: performance.now(), outcome };
		reads.set(path, entry);
		const end = (): void => {
			reads.delete(path);
			running--;
			startNext();
		};
		outcome.then(end, end);
		startNext();
		return entry;
	};
	return {
		outcome: (path, read, waitMs, deadline) => {
			const { since, outcome } = join(path, read);
			const left = Math.min(deadline, since + waitMs) - performance.now();
			if (left <= 0) return Promise.resolve(undefined);
			return new Promise((resolve, reject) => {
				const limit = setTimeout(resolve, left, undefined);
				outcome.then(resolve, reject).finally(() => clearTimeout(limit));
			});
		},
	};
}

const statusReadGate = (): StatusReadGate =>
	realmRegistry(
		"@code-yeongyu/senpi/status-reference-reads/v1",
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

/**
 * Reads the files of one reference for a status answer, by default in the time that answer already allows a locked
 * auth.json.
 * A request still reads with `readConfigReferenceFile` and waits for its file.
 */
export function createStatusReferenceReader(waitMs = FILE_STORAGE_SYNC_LOCK_BUDGET_MS): ConfigReferenceFileReader {
	const deadline = performance.now() + waitMs;
	return async (input) => {
		const read = async (): Promise<ReadOutcome> => {
			try {
				return { text: await readConfigReferenceFile(input) };
			} catch (error) {
				if (error instanceof ConfigReferenceError) return { reason: error.reason };
				throw error;
			}
		};
		const outcome = await statusReadGate().outcome(configReferencePath(input), read, waitMs, deadline);
		if (outcome === undefined) throw new ReferenceCheckTimeoutError(input.field);
		if ("reason" in outcome) throw new ConfigReferenceError(input.field, input.reference, outcome.reason);
		return outcome.text;
	};
}
