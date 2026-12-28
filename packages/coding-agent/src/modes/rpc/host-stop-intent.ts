/**
 * The stop intent: written by whoever is about to signal a host generation, BEFORE the signal, into
 * THAT generation's directory (`generations/<instanceId>/stop-intent.json`), so the record written when
 * the generation ends can name who stopped it and why (senpi#2566).
 *
 * It is scoped to the target generation because a successor shares the endpoint directory with its
 * predecessor during a handoff: an endpoint-wide file would let one generation's exit consume the
 * other's intent. No code path reads or removes another generation's file. This is the one sanctioned
 * cross-writer of generation state (rpc `AGENTS.md`, I3): the sender writes into the target's directory
 * because the target cannot know who is about to stop it.
 *
 * Writing is best-effort and never blocks the signal it precedes. A drain (SIGUSR1) writes nothing:
 * it ends no work.
 *
 * The drain REQUEST lives here too, as the other cross-writer record (senpi#3653): the signal-free way to ask one
 * named generation to drain, on every platform. `drain-request.json` is written by whoever asks (`host stop
 * --drain`) into the target generation's directory and read by its supervisor; `host-drain-request.json` is the
 * supervisor's relay to its host child. A generation advertises that it reads requests through
 * `drain-watch.json`, naming the supervisor pid that armed the watch; an asker trusts that marker only together
 * with an identity proof of that pid. Every request carries a fresh nonce and a watcher delivers each nonce once;
 * an unreadable file is never read as a request, and the reader never removes it. One module because both records
 * are part of the lifecycle supervisor's startup graph, which has a module budget
 * (test/supervisor-import-graph.test.ts).
 */
import { randomUUID } from "node:crypto";
import { type FSWatcher, renameSync, watch, writeFileSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { HostStopSender } from "./host-crash-record.ts";
import { HOST_DAEMON_DIR_ENV, type HostGenerationPaths, hostDaemonDirectoryPaths } from "./host-daemon-paths.ts";
import { generationPaths } from "./host-generation-paths.ts";
import { HOST_INSTANCE_ID_ENV } from "./host-identity-env.ts";
import { ageOf, readJsonObject, writeJsonAtomic } from "./host-state-json.ts";

/** An intent older than this describes some earlier stop, not the death being recorded now. */
const STOP_INTENT_MAX_AGE_MS = 120_000;

/** Shared with callers so they never kill a supervisor while it is reaping its child. */
export const CHILD_STOP_TIMEOUT_MS = 5_000;
export const CHILD_KILL_EXIT_TIMEOUT_MS = 30_000;
/** How often a Linux supervisor re-checks that its host child is still its own live process (`/proc`, spawns nothing). */
export const CHILD_LIVENESS_RECHECK_MS = 15_000;
/** The same re-check off Linux, where each one spawns a `ps`: once a minute. */
export const CHILD_LIVENESS_RECHECK_PS_MS = 60_000;

/** The re-check cadence on `platform`; the supervisor and its tests both read it here. */
export function childLivenessRecheckMs(platform: NodeJS.Platform = process.platform): number {
	return platform === "linux" ? CHILD_LIVENESS_RECHECK_MS : CHILD_LIVENESS_RECHECK_PS_MS;
}

const SENDER_KINDS: ReadonlySet<string> = new Set(["ensure", "supervisor", "stop", "successor", "handoff"]);

export interface HostStopIntent {
	readonly sender: HostStopSender;
	/** Present once a second sender acted on the same stop (the supervisor after an outer caller). */
	readonly chain?: readonly HostStopSender[];
	readonly targetPid: number;
	readonly reason: string;
	readonly signal: string;
	readonly at: string;
	/** An owner's stop: the supervisor skips the stall wait (SIGTERM, then SIGKILL after the ordinary window; senpi#7811). */
	readonly immediate?: true;
}

export async function writeStopIntent(
	generation: HostGenerationPaths,
	intent: HostStopIntent,
	log: (message: string) => void = (message) => void process.stderr.write(`${message}\n`),
): Promise<void> {
	try {
		await writeJsonAtomic(generation.stopIntentFile, intent);
	} catch (cause) {
		log(`could not record the stop intent for ${generation.dir}: ${cause instanceof Error ? cause.message : cause}`);
	}
}

/**
 * Writes the intent of a stop that may still be refused, and returns how to take it back: what was there before returns,
 * and an intent somebody else has written since stays.
 */
export async function announceStopIntent(
	generation: HostGenerationPaths,
	intent: HostStopIntent,
): Promise<() => Promise<void>> {
	const previous = await readJsonObject(generation.stopIntentFile);
	await writeStopIntent(generation, intent);
	return async () => {
		const current = parseStopIntent((await readJsonObject(generation.stopIntentFile)) ?? {});
		if (current?.sender.pid !== intent.sender.pid || current.at !== intent.at || current.reason !== intent.reason)
			return;
		if (previous === undefined) await clearStopIntent(generation);
		else await writeJsonAtomic(generation.stopIntentFile, previous).catch(() => undefined);
	};
}

/** This generation's own intent while it is fresh; a stale one is removed and reads as none. */
export async function readStopIntent(
	generation: HostGenerationPaths,
	options: { readonly now?: number; readonly maxAgeMs?: number } = {},
): Promise<HostStopIntent | undefined> {
	const raw = await readJsonObject(generation.stopIntentFile);
	if (raw === undefined) return undefined;
	const intent = parseStopIntent(raw);
	const age = ageOf(raw.at, options.now ?? Date.now());
	if (intent !== undefined && age !== undefined && age <= (options.maxAgeMs ?? STOP_INTENT_MAX_AGE_MS)) return intent;
	await clearStopIntent(generation);
	return undefined;
}

/** Read-and-clear: the record that cites the intent is the intent's only consumer. */
export async function consumeStopIntent(
	generation: HostGenerationPaths,
	now: number = Date.now(),
): Promise<HostStopIntent | undefined> {
	const intent = await readStopIntent(generation, { now });
	if (intent !== undefined) await clearStopIntent(generation);
	return intent;
}

async function clearStopIntent(generation: HostGenerationPaths): Promise<void> {
	await rm(generation.stopIntentFile, { force: true }).catch(() => undefined);
}

/**
 * The supervisor's own intent before it signals its child. An OUTER intent for this generation (an
 * ensure, `host stop`, a handoff) is never overwritten: the supervisor appends itself to its chain and
 * its shutdown reason to the outer reason, so the record keeps naming the original sender.
 */
export function layeredSupervisorIntent(
	outer: HostStopIntent | undefined,
	supervisor: HostStopSender,
	stop: { readonly targetPid: number; readonly reason: string; readonly at: string },
): HostStopIntent {
	if (outer === undefined) return { sender: supervisor, signal: "SIGTERM", ...stop };
	return {
		sender: outer.sender,
		chain: [...(outer.chain ?? [outer.sender]), supervisor],
		targetPid: stop.targetPid,
		reason: `${outer.reason} -> ${stop.reason}`,
		signal: "SIGTERM",
		at: stop.at,
		...(outer.immediate === true ? { immediate: true } : {}),
	};
}

function parseStopIntent(raw: Record<string, unknown>): HostStopIntent | undefined {
	const sender = parseSender(raw.sender);
	const chain = Array.isArray(raw.chain) ? raw.chain.map(parseSender) : undefined;
	if (sender === undefined || chain?.some((entry) => entry === undefined)) return undefined;
	if (typeof raw.reason !== "string" || typeof raw.at !== "string") return undefined;
	return {
		sender,
		...(chain ? { chain: chain.filter((entry) => entry !== undefined) } : {}),
		targetPid: typeof raw.targetPid === "number" ? raw.targetPid : 0,
		reason: raw.reason,
		signal: typeof raw.signal === "string" ? raw.signal : "SIGTERM",
		at: raw.at,
		...(raw.immediate === true ? { immediate: true } : {}),
	};
}

function parseSender(value: unknown): HostStopSender | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const pid = Reflect.get(value, "pid");
	const kind = Reflect.get(value, "kind");
	const generation = Reflect.get(value, "generation");
	if (typeof pid !== "number" || typeof kind !== "string" || !isSenderKind(kind)) return undefined;
	return { pid, kind, ...(typeof generation === "string" ? { generation } : {}) };
}

function isSenderKind(kind: string): kind is HostStopSender["kind"] {
	return SENDER_KINDS.has(kind);
}

/** How often a generation looks for a drain request when it cannot watch the directory: the supersession cadence. */
export const DRAIN_REQUEST_POLL_MS = 1_000;
/**
 * The backup poll while the directory watch is armed (senpi#3747): the watch delivers a request as it lands,
 * so an idle generation no longer reads the file every second; the poll only covers an event the watch missed.
 */
const DRAIN_REQUEST_WATCHED_POLL_MS = 5_000;

export interface HostDrainRequest {
	readonly sender: HostStopSender;
	readonly reason: string;
	readonly at: string;
	/** Distinguishes one request from the next; a watcher delivers each nonce once. */
	readonly nonce: string;
	/** A hard stop instead of a drain: asked only of a generation whose watch says it `stops` (senpi#8595). */
	readonly stop?: true;
}

/** Records a drain request for whoever polls `file`. Atomic: a reader sees no request or a whole one. */
export async function writeDrainRequest(
	file: string,
	request: { readonly sender: HostStopSender; readonly reason: string; readonly stop?: true },
): Promise<void> {
	const record: HostDrainRequest = { ...request, at: new Date().toISOString(), nonce: randomUUID() };
	await writeJsonAtomic(file, record);
}

/**
 * Calls `onRequest` for every distinct request that appears at `file`, including one already there
 * when the watch arms. The file's directory is watched, so a request is read when it lands; a poll every
 * `DRAIN_REQUEST_WATCHED_POLL_MS` backs the watch up, and every `DRAIN_REQUEST_POLL_MS` when the directory
 * cannot be watched. `pollMs` overrides the poll interval. `onFinished` hears the host child's last report from the same
 * directory through the same watch: a supervisor holds one OS watch for both. Unref'd: a drain watch must never be the
 * reason a process stays up.
 */
export function watchDrainRequest(
	file: string,
	onRequest: (request: HostDrainRequest) => void,
	options: {
		readonly pollMs?: number;
		readonly finished?: { readonly file: string; readonly onFinished: (finished: HostChildFinished) => void };
	} = {},
): () => void {
	let stopped = false;
	let timer: ReturnType<typeof setInterval> | undefined;
	let watcher: FSWatcher | undefined;
	const readers = new Map([[basename(file), onceEach(() => readDrainRequest(file), onRequest)]]);
	if (options.finished !== undefined) {
		const { file: finishedFile, onFinished } = options.finished;
		readers.set(
			basename(finishedFile),
			onceEach(() => readHostChildFinished(finishedFile), onFinished),
		);
	}
	const isStopped = (): boolean => stopped;
	const poll = (): void => {
		for (const read of readers.values()) read(isStopped);
	};
	const schedule = (intervalMs: number): void => {
		if (timer !== undefined) clearInterval(timer);
		timer = setInterval(poll, options.pollMs ?? intervalMs);
		timer.unref?.();
	};
	try {
		watcher = watch(dirname(file), { persistent: false }, (_event, changed) => {
			if (changed === null) poll();
			else readers.get(changed)?.(isStopped);
		});
		watcher.on("error", () => {
			watcher?.close();
			watcher = undefined;
			if (!stopped) schedule(DRAIN_REQUEST_POLL_MS);
		});
	} catch {
		watcher = undefined;
	}
	schedule(watcher === undefined ? DRAIN_REQUEST_POLL_MS : DRAIN_REQUEST_WATCHED_POLL_MS);
	poll();
	return () => {
		stopped = true;
		if (timer !== undefined) clearInterval(timer);
		watcher?.close();
	};
}

/** Reads a record on every call, one read at a time, and delivers each nonce once. */
function onceEach<T extends { readonly nonce: string }>(
	read: () => Promise<T | undefined>,
	deliver: (record: T) => void,
): (stopped: () => boolean) => void {
	let reading = false;
	let lastNonce: string | undefined;
	return (stopped) => {
		if (stopped() || reading) return;
		reading = true;
		void read()
			.then((record) => {
				if (stopped() || record === undefined || record.nonce === lastNonce) return;
				lastNonce = record.nonce;
				deliver(record);
			}, ignore)
			.finally(() => {
				reading = false;
			});
	};
}

/** The request at `file`, or nothing when it is absent or does not parse as one. */
export async function readDrainRequest(file: string): Promise<HostDrainRequest | undefined> {
	const raw = await readJsonObject(file);
	if (raw === undefined) return undefined;
	const sender = parseSender(raw.sender);
	if (sender === undefined) return undefined;
	if (typeof raw.reason !== "string" || typeof raw.at !== "string" || typeof raw.nonce !== "string") return undefined;
	return {
		sender,
		reason: raw.reason,
		at: raw.at,
		nonce: raw.nonce,
		...(raw.stop === true ? { stop: true } : {}),
	};
}

/**
 * Where the supervisor's relay goes when its generation directory cannot take it (senpi#7044): `supervisorDir` is the
 * private directory only that supervisor writes, which its host child is told at spawn.
 */
export function supervisorDrainRelayFile(supervisorDir: string): string {
	return join(supervisorDir, "host-drain-request.json");
}

/** What a supervisor publishes once its watch is armed: the pid an asker must prove before asking. */
export interface HostDrainWatch {
	readonly pid: number;
	/** The generation writes `drain-held.json` once a drain holds its sessions, so an asker can wait for it. */
	readonly reportsHeld?: boolean;
	/** The supervisor also takes a hard stop as a request. An older one would drain on it, so it is never sent there. */
	readonly stops?: boolean;
}

export async function writeDrainWatch(file: string, watch: HostDrainWatch): Promise<void> {
	await writeJsonAtomic(file, { ...watch, at: new Date().toISOString() });
}

/** The advertised watcher pid, or nothing: a generation without the marker cannot be asked this way. */
export async function readDrainWatch(file: string): Promise<HostDrainWatch | undefined> {
	const raw = await readFileOrUndefined(file);
	if (raw === undefined) return undefined;
	try {
		const parsed: unknown = JSON.parse(raw);
		const pid = typeof parsed === "object" && parsed !== null ? Reflect.get(parsed, "pid") : undefined;
		if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return undefined;
		return {
			pid,
			reportsHeld: Reflect.get(Object(parsed), "reportsHeld") === true,
			stops: Reflect.get(Object(parsed), "stops") === true,
		};
	} catch {
		return undefined;
	}
}

/**
 * The relay file a SUPERVISED host child polls, derived from what its supervisor told it at spawn
 * (daemon directory + instance id). A host started bare has no supervisor to relay anything.
 */
export function hostChildDrainRequestFile(env: NodeJS.ProcessEnv = process.env): string | undefined {
	return hostChildGeneration(env)?.childDrainRequestFile;
}

/** The generation a supervised host child belongs to: its relay file, and the drain request its supervisor reads. */
export function hostChildGeneration(env: NodeJS.ProcessEnv = process.env): HostGenerationPaths | undefined {
	const daemonDir = env[HOST_DAEMON_DIR_ENV];
	const instanceId = env[HOST_INSTANCE_ID_ENV];
	if (!daemonDir || !instanceId) return undefined;
	return generationPaths(hostDaemonDirectoryPaths(daemonDir), instanceId);
}

/** The last act of a host child: all that is left is that its process ends with `exitCode`. */
export interface HostChildFinished {
	readonly pid: number;
	readonly exitCode: number;
	readonly nonce: string;
}

/**
 * Ends this host process. `process.exit` waits for Node's thread pool, so a file operation that never returns would
 * keep a finished host alive for ever: the supervisor is told first, and ends a host that is still there after a
 * bounded time (senpi#8453). Synchronous, because nothing may run between the report and the exit.
 */
export function exitHostChild(exitCode: number): never {
	const file = hostChildGeneration()?.childFinishedFile;
	if (file !== undefined) {
		const finished: HostChildFinished = { pid: process.pid, exitCode, nonce: randomUUID() };
		try {
			writeFileSync(`${file}.tmp`, JSON.stringify(finished), { mode: 0o600 });
			renameSync(`${file}.tmp`, file);
		} catch {
			// The generation directory is gone or full: this host then ends as it did before the report existed.
		}
	}
	process.exit(exitCode);
}

async function readHostChildFinished(file: string): Promise<HostChildFinished | undefined> {
	const raw = await readJsonObject(file);
	if (typeof raw?.pid !== "number" || typeof raw.exitCode !== "number" || typeof raw.nonce !== "string")
		return undefined;
	return { pid: raw.pid, exitCode: raw.exitCode, nonce: raw.nonce };
}

async function readFileOrUndefined(file: string): Promise<string | undefined> {
	try {
		return await readFile(file, "utf8");
	} catch {
		return undefined;
	}
}

function ignore(): void {}
