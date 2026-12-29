import { type Stats, unwatchFile, watchFile } from "node:fs";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { closeWatcher, watchesEndWithProcess, watchWithErrorHandler } from "../../../../utils/fs-watch.ts";
import type { WatchEventListener, WatchEventSource } from "./watch-engine.ts";

export interface RecursiveWatchWorker {
	on(event: "message", listener: (message: unknown) => void): this;
	on(event: "error", listener: (error: Error) => void): this;
	postMessage(message: unknown): void;
	unref?(): void;
	terminate(): Promise<number>;
}

export type RecursiveWatchWorkerFactory = () => RecursiveWatchWorker;

export type FsWatchEventSourceOptions = {
	readonly platform?: NodeJS.Platform;
	readonly createRecursiveWorker?: RecursiveWatchWorkerFactory;
};

type RecursiveWatchEvent = { readonly eventType: string; readonly filename: string | null };

type RecursiveWatchMessage =
	| ({ readonly kind: "event"; readonly id: number } & RecursiveWatchEvent)
	| { readonly kind: "events"; readonly id: number; readonly events: readonly RecursiveWatchEvent[] }
	| { readonly kind: "error"; readonly id: number; readonly message: string; readonly code?: string };

const RECURSIVE_WATCH_WORKER_SOURCE = `
const { lstatSync, readdirSync, statSync, watch } = require("node:fs");
const { parentPort } = require("node:worker_threads");

if (!parentPort) throw new Error("Recursive watch worker requires a parent port");

const watchers = new Map();
const cancelled = new Set();
const isCancelled = (message) =>
	cancelled.has(message.id) || (message.active !== undefined && Atomics.load(message.active, 0) === 0);
// senpi#4999: one batch per subscription is in flight until the main thread acks it; events
// arriving meanwhile are deduplicated here, so a busy main thread never builds a backlog.
const MAX_PENDING_EVENTS = 256;
const outboxes = new Map();
const deliver = (id, eventType, filename) => {
	let outbox = outboxes.get(id);
	if (!outbox) {
		outbox = { inFlight: false, overflow: false, pending: new Map() };
		outboxes.set(id, outbox);
	}
	if (!outbox.inFlight) {
		outbox.inFlight = true;
		parentPort.postMessage({ kind: "events", id, events: [{ eventType, filename }] });
		return;
	}
	if (outbox.overflow) return;
	outbox.pending.set(JSON.stringify([eventType, filename]), { eventType, filename });
	if (outbox.pending.size > MAX_PENDING_EVENTS) {
		outbox.overflow = true;
		outbox.pending.clear();
	}
};
const flush = (id) => {
	const outbox = outboxes.get(id);
	if (!outbox) return;
	if (outbox.overflow) {
		outbox.overflow = false;
		parentPort.postMessage({ kind: "events", id, events: [{ eventType: "rename", filename: null }] });
		return;
	}
	if (outbox.pending.size === 0) {
		outbox.inFlight = false;
		return;
	}
	const events = [...outbox.pending.values()];
	outbox.pending.clear();
	parentPort.postMessage({ kind: "events", id, events });
};
// A directory the OS will not watch is compared by stat instead, at the pace of the macOS entry checks. As there, a
// named entry is followed when it is a link.
const POLL_INTERVAL_MS = 1000;
const polls = new Map();
let pollTimer;
const statOf = (path, read = lstatSync) => {
	try {
		return read(path);
	} catch {
		return undefined;
	}
};
// As with a watch on the parent, what happens inside a child directory is not a change of that child.
const signature = (stats) =>
	stats.isDirectory()
		? stats.dev + ":" + stats.ino + ":" + stats.birthtimeMs
		: [stats.dev, stats.ino, stats.size, stats.mtimeMs, stats.ctimeMs].join(":");
const look = ({ path, entries }) => {
	const seen = new Map();
	const self = statOf(path);
	if (self) seen.set("", signature(self));
	let names = entries;
	try {
		names ??= readdirSync(path);
	} catch {
		return seen;
	}
	for (const name of names) {
		const stats = statOf(path + "/" + name);
		if (!stats) continue;
		const target = entries && stats.isSymbolicLink() ? statOf(path + "/" + name, statSync) : undefined;
		seen.set(name, target ? signature(stats) + ">" + signature(target) : signature(stats));
	}
	return seen;
};
const pollAll = () => {
	for (const [id, poll] of polls) {
		if (isCancelled(poll.message)) continue;
		const before = poll.seen;
		poll.seen = look(poll.message);
		const { path } = poll.message;
		for (const name of new Set([...before.keys(), ...poll.seen.keys()])) {
			if (before.get(name) === poll.seen.get(name)) continue;
			deliver(id, "rename", name || path.slice(path.lastIndexOf("/") + 1));
		}
	}
};
const fallBack = (message, error) => {
	parentPort.postMessage({
		kind: "error",
		id: message.id,
		message: error instanceof Error ? error.message : String(error),
		code: error?.code,
	});
	const limited = error?.code === "ENOSPC" || error?.code === "EMFILE";
	if (!message.statFallback || (!limited && !(message.catchUp && error?.code === "ENOENT"))) return;
	watchers.get(message.id)?.close();
	watchers.delete(message.id);
	polls.set(message.id, { message, seen: look(message) });
	pollTimer ??= setInterval(pollAll, POLL_INTERVAL_MS);
	deliver(message.id, "change", null);
};
parentPort.on("message", (message) => {
	if (message.kind === "ack") {
		flush(message.id);
		return;
	}
	if (message.kind === "unwatch") {
		cancelled.add(message.id);
		outboxes.delete(message.id);
		watchers.get(message.id)?.close();
		watchers.delete(message.id);
		if (polls.delete(message.id) && polls.size === 0) {
			clearInterval(pollTimer);
			pollTimer = undefined;
		}
		return;
	}
	if (message.kind !== "watch") return;
	if (isCancelled(message)) return;
	try {
		const watcher = watch(
			message.path,
			{ recursive: message.recursive !== false, encoding: "utf8" },
			(eventType, filename) => {
				if (isCancelled(message)) return;
				deliver(message.id, eventType, typeof filename === "string" ? filename : null);
			},
		);
		if (isCancelled(message)) {
			watcher.close();
			return;
		}
		watcher.on("error", (error) => {
			if (!isCancelled(message) && !polls.has(message.id)) fallBack(message, error);
		});
		watchers.set(message.id, watcher);
		if (message.catchUp) deliver(message.id, "change", null);
	} catch (error) {
		fallBack(message, error);
	}
});
`;

function createRecursiveWatchWorker(): RecursiveWatchWorker {
	return new Worker(RECURSIVE_WATCH_WORKER_SOURCE, {
		eval: true,
	});
}

/**
 * Per-subscription state for the shared recursive-watch worker. `onError` belongs to
 * the source that registered the subscription, so a shared worker fans message errors
 * and worker-death errors back to each subscriber's own handler.
 */
type RecursiveWatchSubscription = {
	readonly path: string;
	readonly listener: WatchEventListener;
	readonly recursive: boolean;
	readonly entries: readonly string[] | undefined;
	readonly statFallback: boolean;
	readonly active: Int32Array;
	readonly onError: (error: unknown, path: string) => void;
};

/**
 * Process-wide worker state, keyed by the worker-factory identity. The default
 * factory maps to one entry, so every event source created without an injected
 * factory shares one worker; a test that injects its own fake gets an isolated
 * registry and never observes production state.
 */
type RecursiveWorkerState = {
	worker?: RecursiveWatchWorker;
	readonly subscriptions: Map<number, RecursiveWatchSubscription>;
	nextSubscriptionId: number;
};

const recursiveWorkerStates = new Map<RecursiveWatchWorkerFactory, RecursiveWorkerState>();

/**
 * Test seam: drops every shared worker registry. Termination is best-effort — a
 * worker that already failed to terminate must not keep a teardown sequence from
 * resetting the table. Returns the termination promises for callers that care.
 */
export function resetFsWatchWorkersForTests(): Array<Promise<number>> {
	const terminations: Array<Promise<number>> = [];
	for (const state of recursiveWorkerStates.values()) {
		if (state.worker) terminations.push(state.worker.terminate().catch(() => 0));
	}
	recursiveWorkerStates.clear();
	return terminations;
}

function isRecursiveWatchMessage(message: unknown): message is RecursiveWatchMessage {
	if (typeof message !== "object" || message === null || !("kind" in message)) return false;
	if (!("id" in message) || typeof message.id !== "number") return false;
	if (message.kind === "error") return "message" in message && typeof message.message === "string";
	if (message.kind === "events") return "events" in message && Array.isArray(message.events);
	return (
		message.kind === "event" &&
		"eventType" in message &&
		typeof message.eventType === "string" &&
		"filename" in message &&
		(message.filename === null || typeof message.filename === "string")
	);
}

/**
 * Platforms whose fs.watch handles are expensive to create and tear down on the
 * interactive main thread: inotify tree walks on Linux, FSEvents stream rendezvous on
 * macOS. Non-recursive per-directory watches pay the same FSEvents setup latency —
 * measured 2.7-8.0s per watch-engine target under system load — so every directory watch
 * is offloaded, not only recursive ones.
 */
const WORKER_OFFLOADED_WATCH_PLATFORMS: ReadonlySet<NodeJS.Platform> = new Set(["linux", "darwin"]);

const ENTRY_POLL_INTERVAL_MS = 1000;

/**
 * Stats the named children instead of watching their directory. FSEvents has no
 * non-recursive mode: with `recursive: false` the runtime drops deeper events only after
 * fseventsd has served them, so a watch on a project root costs CPU for every write in
 * the tree, once per session.
 */
function pollEntries(directory: string, entries: readonly string[], listener: WatchEventListener): () => void {
	const stops = entries.map((entry) => {
		const path = join(directory, entry);
		const onStat = (current: Stats, previous: Stats): void => {
			if (
				current.ino !== previous.ino ||
				current.size !== previous.size ||
				current.mtimeMs !== previous.mtimeMs ||
				current.ctimeMs !== previous.ctimeMs
			) {
				listener("change", entry);
			}
		};
		watchFile(path, { interval: ENTRY_POLL_INTERVAL_MS, persistent: false }, onStat);
		return () => unwatchFile(path, onStat);
	});
	return () => {
		for (const stop of stops) stop();
	};
}

/** Production event source. Watch setup and teardown run off the interactive main thread. */
export function createFsWatchEventSource(
	onError: (error: unknown, path: string) => void = () => {},
	options: FsWatchEventSourceOptions = {},
): WatchEventSource {
	const createWorker = options.createRecursiveWorker ?? createRecursiveWatchWorker;
	let state = recursiveWorkerStates.get(createWorker);
	if (!state) {
		state = { subscriptions: new Map(), nextSubscriptionId: 1 };
		recursiveWorkerStates.set(createWorker, state);
	}
	const recursiveSubscriptions = state.subscriptions;

	const ensureRecursiveWorker = (): RecursiveWatchWorker => {
		if (state.worker) return state.worker;
		const worker = createWorker();
		worker.on("message", (message) => {
			if (!isRecursiveWatchMessage(message)) return;
			if (message.kind === "events") {
				try {
					const subscription = recursiveSubscriptions.get(message.id);
					if (subscription)
						for (const event of message.events) subscription.listener(event.eventType, event.filename);
				} finally {
					// A retired worker (last unsubscribe, or replaced after a crash) takes no more commands.
					if (state.worker === worker) worker.postMessage({ kind: "ack", id: message.id });
				}
				return;
			}
			const subscription = recursiveSubscriptions.get(message.id);
			if (!subscription) return;
			if (message.kind === "event") {
				subscription.listener(message.eventType, message.filename);
				return;
			}
			subscription.onError(Object.assign(new Error(message.message), { code: message.code }), subscription.path);
		});
		worker.on("error", (error) => {
			for (const subscription of recursiveSubscriptions.values()) subscription.onError(error, subscription.path);
			// A worker that raised an uncaught error is dead; keeping it would leave every
			// live subscription silent. Drop it and move the survivors to a fresh worker.
			if (state.worker !== worker) return;
			state.worker = undefined;
			if (recursiveSubscriptions.size === 0) return;
			const replacement = ensureRecursiveWorker();
			for (const [id, subscription] of recursiveSubscriptions) {
				replacement.postMessage({
					kind: "watch",
					id,
					path: subscription.path,
					recursive: subscription.recursive,
					entries: subscription.entries,
					catchUp: true,
					statFallback: subscription.statFallback,
					active: subscription.active,
				});
			}
		});
		state.worker = worker;
		return worker;
	};

	return (path, listener, watchOptions) => {
		const entries = watchOptions?.entries;
		const catchUp = watchOptions?.catchUp ?? false;
		const statFallback = watchOptions?.statFallback ?? false;
		if ((options.platform ?? process.platform) === "darwin" && entries) {
			return pollEntries(path, entries, listener);
		}
		if (WORKER_OFFLOADED_WATCH_PLATFORMS.has(options.platform ?? process.platform)) {
			const id = state.nextSubscriptionId++;
			const recursive = watchOptions?.recursive ?? false;
			const active = new Int32Array(new SharedArrayBuffer(4));
			Atomics.store(active, 0, 1);
			ensureRecursiveWorker().postMessage({
				kind: "watch",
				id,
				path,
				recursive,
				entries,
				catchUp,
				statFallback,
				active,
			});
			recursiveSubscriptions.set(id, { path, listener, recursive, entries, statFallback, active, onError });
			let closing: Promise<void> | undefined;
			return () => {
				if (!recursiveSubscriptions.delete(id)) return closing;
				Atomics.store(active, 0, 0);
				if (watchesEndWithProcess()) return closing;
				// Resolve at unsubscribe time: the worker may have been replaced after a crash.
				const worker = state.worker;
				if (!worker) return closing;
				worker.postMessage({ kind: "unwatch", id });
				if (recursiveSubscriptions.size > 0) return;
				state.worker = undefined;
				// A worker blocked in a native call finishes terminating only when that call returns; unref it so it can never
				// keep the process alive on its way out (senpi#3711).
				worker.unref?.();
				closing = worker.terminate().then(
					() => undefined,
					(error: unknown) => {
						onError(error, path);
						throw error;
					},
				);
				return closing;
			};
		}

		const watcher = watchWithErrorHandler(
			path,
			listener,
			() => onError(new Error(`fs.watch failed for ${path}`), path),
			{ recursive: watchOptions?.recursive ?? false },
		);
		if (catchUp) listener("change", null);
		return () => closeWatcher(watcher);
	};
}
