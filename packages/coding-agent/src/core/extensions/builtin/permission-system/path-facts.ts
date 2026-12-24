import type { BigIntStats } from "node:fs";
import { promises as fs } from "node:fs";
import { parse, sep } from "node:path";
import {
	type OpenFreeResolution,
	type OpenFreeWalkIo,
	realpathWithoutOpenWith,
} from "../../../../utils/realpath-without-open.ts";
import {
	automountTriggerPathSync,
	RESOLUTION_TIMED_OUT,
	UNMOUNTED_AUTOMOUNT,
	withResolutionDeadline,
} from "@code-yeongyu/senpi-machine-ops";

/** How long one filesystem fact may take before it is recorded as timed out (the automount helper's deadline). */
export const PATH_FACT_DEADLINE_MS = 5000;
/** Rounds of fetching a decision's missing facts: each round can reveal one more link hop or listed directory. */
const MAX_FACT_ROUNDS = 256;

export type FactKind = "lstat" | "stat" | "readlink" | "readdir" | "realpath";

/**
 * The longest start of an absolute `path` that a system call takes, cut between two names: `stat` of more fails. A climb
 * to the existing ancestors starts here, since for a long quoted text each lookup of more would keep the whole text up to
 * its name. A missing folder is no reason to stop: a file system can answer below a folder it does not list.
 */
export function longestLookup(path: string): string {
	// Bytes on macOS and Linux, UTF-16 units on Windows. A text has at least as many bytes as units.
	const limit = process.platform === "darwin" ? 1024 : process.platform === "win32" ? 32_767 : 4096;
	return path.length <= limit ? path : path.slice(0, Math.max(path.lastIndexOf(sep, limit), parse(path).root.length));
}

type Fact = { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly code: string };

/** A probe the facts did not hold yet: thrown by a synchronous reader so its caller ends like on an I/O error. */
class FactNotFetched extends Error {
	readonly code = "EFACTPENDING";
}

const keyOf = (kind: FactKind, path: string): string => `${kind}\0${path}`;

/** What a probe under an unmounted automount trigger throws: the probe itself would never return (senpi#4565). */
function unmountedAutomount(path: string): Error {
	return Object.assign(new Error(`${UNMOUNTED_AUTOMOUNT}: ${path}`), { code: UNMOUNTED_AUTOMOUNT, path });
}

/**
 * A walk that read only fetched facts, with each component it checked against the automount view and whether that
 * refused it. The facts never change, so the walk answers the same while every one of those checks does.
 */
interface RememberedWalk {
	readonly resolution: OpenFreeResolution;
	readonly checked: readonly (readonly [path: string, refused: boolean])[];
}

/**
 * Filesystem answers for one permission decision (senpi#4565). The decision runs synchronously on the host thread (the
 * dispatch fence cannot yield), so it never calls the filesystem itself: it reads these facts, and a fact not fetched
 * yet throws with code `EFACTPENDING`, which every reader already treats like any I/O error (the conservative answer).
 * {@link decideWithPathFacts} fetches what a run missed, off the host thread, and runs the decision again. What the runs
 * work out from the facts and the automount view (answers per view and path, walks over fetched facts) is kept for the
 * decision's later runs, never for another decision.
 */
export class PathFacts {
	readonly #facts = new Map<string, Fact>();
	readonly #fetch: FactFetcher;

	constructor(fetch: FactFetcher = fetchFromFilesystem) {
		this.#fetch = fetch;
	}
	readonly #missing = new Map<string, { readonly kind: FactKind; readonly path: string }>();
	/** How many reads found a fact not fetched yet: a walk during which this grew ended on a guess. */
	#pendingReads = 0;
	/** This decision's automount answers, by view and path: every round checks the same paths again. */
	readonly #triggerAnswers = new WeakMap<object, Map<string, string | undefined>>();
	/** Walks that read only fetched facts, by absolute path. */
	readonly #walks = new Map<string, RememberedWalk>();
	/** The checks of the walk being remembered, so far. */
	#checked: [path: string, refused: boolean][] | undefined;
	/** What each {@link PathFacts.once} computation answered for this decision. */
	readonly #once = new Map<() => unknown, unknown>();

	lstat(path: string): BigIntStats {
		return this.#read("lstat", path) as BigIntStats;
	}

	/** `lstat`, or `undefined` for a name that does not exist (`throwIfNoEntry: false`). */
	lstatIfPresent(path: string): BigIntStats | undefined {
		try {
			return this.lstat(path);
		} catch (error) {
			const code = (error as { code?: unknown }).code;
			if (code === "ENOENT" || code === "ENOTDIR" || code === UNMOUNTED_AUTOMOUNT) return undefined;
			throw error;
		}
	}

	stat(path: string): BigIntStats {
		return this.#read("stat", path) as BigIntStats;
	}

	/** Whether `stat` answers (symlinks followed), like an `access(F_OK)` check; a pending fact answers false. */
	exists(path: string): boolean {
		try {
			this.stat(path);
			return true;
		} catch {
			return false;
		}
	}

	readlink(path: string): string {
		return this.#read("readlink", path) as string;
	}

	readdir(path: string): string[] {
		return this.#read("readdir", path) as string[];
	}

	realpath(path: string): string {
		return this.#read("realpath", path) as string;
	}

	/** Whether `realpath` answers; a pending fact answers false. */
	resolves(path: string): boolean {
		try {
			this.realpath(path);
			return true;
		} catch {
			return false;
		}
	}

	/** The open-free walker's calls, answered from these facts; a walk over fetched facts is remembered. */
	readonly walkIo: OpenFreeWalkIo = {
		refuseUnmountedAutomountPath: (path) => {
			const refused = this.#refused(path);
			this.#checked?.push([path, refused]);
			if (refused) throw unmountedAutomount(path);
		},
		lstatIsLink: (path) => this.lstat(path).isSymbolicLink(),
		readlink: (path) => this.readlink(path),
		remember: (absolutePath, walk) => this.#remember(absolutePath, walk),
	};

	/** Whether the last run read a fact that was not fetched yet. */
	get incomplete(): boolean {
		return this.#missing.size > 0;
	}

	/**
	 * What `compute` answers for this decision, computed on the first call: every fact round re-runs the decision, so a
	 * value it builds from outside these facts (the shipped resource roots) is built once per decision and never shared
	 * with another one. It is kept by `compute` itself, which must be the same function on every call.
	 */
	once<T>(compute: () => T): T {
		if (this.#once.has(compute)) return this.#once.get(compute) as T;
		const value = compute();
		this.#once.set(compute, value);
		return value;
	}

	/** Whether a probe of `path` is refused: it is under an unmounted automount trigger (answered once per view). */
	#refused(path: string): boolean {
		return automountTriggerPathSync(path, this.#triggerAnswers) !== undefined;
	}

	#read(kind: FactKind, path: string): unknown {
		if (this.#refused(path)) throw unmountedAutomount(path);
		const fact = this.#facts.get(keyOf(kind, path));
		if (fact === undefined) {
			this.#pendingReads += 1;
			this.#missing.set(keyOf(kind, path), { kind, path });
			throw new FactNotFetched(`fact not fetched yet: ${kind} ${path}`);
		}
		if (fact.ok) return fact.value;
		throw Object.assign(new Error(`${fact.code}: ${kind} ${path}`), { code: fact.code, path });
	}

	/**
	 * The walk of `absolutePath`: an earlier one's answer while every component it checked gets the same automount answer,
	 * else the walk itself, remembered when it read no fact that was not fetched yet.
	 */
	#remember(absolutePath: string, walk: () => OpenFreeResolution): OpenFreeResolution {
		const known = this.#walks.get(absolutePath);
		if (known !== undefined && known.checked.every(([path, refused]) => this.#refused(path) === refused))
			return known.resolution;
		const pendingReads = this.#pendingReads;
		const checked: [path: string, refused: boolean][] = [];
		this.#checked = checked;
		try {
			const resolution = walk();
			// A walk that read a fact not fetched yet ended on a guess: the next round walks it again.
			if (this.#pendingReads === pendingReads) this.#walks.set(absolutePath, { resolution, checked });
			return resolution;
		} finally {
			this.#checked = undefined;
		}
	}

	/** Fetch every fact the last run missed, each bounded by {@link PATH_FACT_DEADLINE_MS}. */
	async fetchMissing(deadlineMs = PATH_FACT_DEADLINE_MS): Promise<void> {
		const wanted = [...this.#missing.entries()];
		this.#missing.clear();
		await Promise.all(
			wanted.map(async ([key, { kind, path }]) => {
				const fact = await boundedFact(this.#fetch(kind, path), deadlineMs);
				// Only runs racing on these facts fetch one twice, and the second answer may differ: no walk that read the
				// first is answered again.
				if (this.#facts.has(key)) this.#walks.clear();
				this.#facts.set(key, fact);
			}),
		);
	}
}

/** Where a fact comes from: the filesystem, or a stand-in that tests make block or fail. */
export type FactFetcher = (kind: FactKind, path: string) => Promise<unknown>;

const fetchFromFilesystem: FactFetcher = (kind, path) =>
	kind === "lstat"
		? fs.lstat(path, { bigint: true })
		: kind === "stat"
			? fs.stat(path, { bigint: true })
			: kind === "readlink"
				? fs.readlink(path)
				: kind === "readdir"
					? fs.readdir(path)
					: fs.realpath(path);

async function boundedFact(io: Promise<unknown>, deadlineMs: number): Promise<Fact> {
	try {
		const value = await withResolutionDeadline(io, deadlineMs);
		return value === RESOLUTION_TIMED_OUT ? { ok: false, code: "ETIMEDOUT" } : { ok: true, value };
	} catch (error) {
		const code = (error as { code?: unknown }).code;
		return { ok: false, code: typeof code === "string" ? code : "EIO" };
	}
}

/**
 * Run a synchronous decision until it no longer reads a fact that was not fetched: each round fetches what the last
 * one missed, off the host thread. Past {@link MAX_FACT_ROUNDS} rounds the last answer stands, which is the
 * conservative one, since every unfetched fact reads as an I/O error.
 */
export async function decideWithPathFacts<T>(decide: (facts: PathFacts) => T, facts = new PathFacts()): Promise<T> {
	// A reader may rethrow a pending fact (a probe whose every error blocks the call): that run is retried too.
	const run = (): { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: unknown } => {
		try {
			return { ok: true, value: decide(facts) };
		} catch (error) {
			return { ok: false, error };
		}
	};
	let answer = run();
	for (let round = 0; facts.incomplete && round < MAX_FACT_ROUNDS; round += 1) {
		await facts.fetchMissing();
		answer = run();
	}
	if (!answer.ok) throw answer.error;
	return answer.value;
}

/** The pending-fact code {@link PathFacts} readers throw; never an answer about the path itself. */
export const FACT_PENDING = "EFACTPENDING";

/** {@link realpathWithoutOpen} for an async caller: every lstat/readlink runs off the host thread, bounded. */
export function realpathWithoutOpenAsync(path: string): Promise<string> {
	return decideWithPathFacts((facts) => realpathWithoutOpenWith(path, facts.walkIo));
}

/**
 * Run a synchronous decision once: its answer when it read no fact that was not fetched, or `undefined` when it missed
 * one (the caller then awaits {@link decideWithPathFacts}). A throw with every fact present is the decision's own.
 */
export function decideNowOrWithPathFacts<T>(decide: () => T, facts: PathFacts): T | undefined {
	try {
		const answer = decide();
		return facts.incomplete ? undefined : answer;
	} catch (error) {
		if (facts.incomplete) return undefined;
		throw error;
	}
}

let active: PathFacts | undefined;

/** Run a synchronous section (it must not await) with `facts` as the ones its path probes read. */
export function withPathFacts<T>(facts: PathFacts, run: () => T): T {
	const previous = active;
	active = facts;
	try {
		return run();
	} finally {
		active = previous;
	}
}

/**
 * The facts of the section running now. Outside {@link withPathFacts} nothing was prefetched, so every probe reads as
 * pending (the conservative answer) and nothing touches the filesystem on the host thread.
 */
export function currentPathFacts(): PathFacts {
	return active ?? new PathFacts();
}
