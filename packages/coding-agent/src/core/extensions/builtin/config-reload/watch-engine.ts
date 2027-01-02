import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, type Stats, statSync } from "node:fs";
import { basename, isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import { ConfigFileLinkTracker, type LinkTargetStat } from "./config-file-links.ts";

export { createFsWatchEventSource } from "./watch-event-source.ts";

export type WatchTarget = {
	readonly id: string;
	readonly kind: "dir" | "dir-recursive";
	readonly path: string;
	readonly allowList?: readonly string[];
	/** Files in scope; directories too, unless `directoryFilter` answers for those. */
	readonly filter?: (relPath: string) => boolean;
	/** Directories to descend into and subscribe to. */
	readonly directoryFilter?: (relPath: string) => boolean;
	/** Built-in config targets only: follow a symlinked config file to its regular-file target (senpi#7795). */
	readonly followConfigFileLinks?: boolean;
};

export type WatchEventListener = (eventType: string, filename: string | null) => void;

export type WatchEventSource = (
	path: string,
	listener: WatchEventListener,
	options?: {
		readonly recursive: boolean;
		/** The only direct children to report, links followed; the source may skip every other event. */
		readonly entries?: readonly string[];
		/**
		 * Raise one name-less event once the watch is in place, so a change made since the caller read the directory is
		 * found. With `statFallback`, a directory that is gone is waited for instead of refused.
		 */
		readonly catchUp?: boolean;
		/** Compare the directory by stat when the system has no watch left for it (ENOSPC, EMFILE). */
		readonly statFallback?: boolean;
	},
) => () => void;

export type WatchClock = {
	setTimeout(callback: () => void, delayMs: number): ReturnType<typeof setTimeout>;
	clearTimeout(timer: ReturnType<typeof setTimeout>): void;
};

export type RealChange = {
	readonly changedPaths: readonly string[];
	readonly created: readonly string[];
	readonly deleted: readonly string[];
};

export type ConfigReloadWatchEngineOptions = {
	readonly targets: readonly WatchTarget[];
	readonly subscribe: WatchEventSource;
	readonly onRealChange: (change: RealChange) => void;
	readonly onError?: (error: unknown, path: string) => void;
	readonly debounceMs?: number;
	readonly clock?: WatchClock;
	/** Test seam. Production callers use SHA-256 of file bytes. */
	readonly hashFile?: (path: string) => string;
	readonly onLinkRefused?: (linkPath: string, realPath: string, reason: string) => void;
	/** Test seam. Production stats the resolved link target. */
	readonly statLinkTarget?: (path: string) => LinkTargetStat;
};

type TargetState = {
	readonly target: ResolvedWatchTarget;
	readonly hashes: Map<string, string>;
	/** Followed config-file links in scope: link path -> resolved target. */
	readonly links: Map<string, string>;
	readonly allowedDirectories: Set<string>;
	/**
	 * Directories the scan actually descended into, which are exactly the
	 * directories worth handing to the OS. Recursive targets subscribe per entry
	 * here instead of registering their whole subtree.
	 */
	readonly watchedDirectories: Map<string, WatchedDirectory>;
	/** Directories currently in scope with the identity each scan found, refreshed by every scan. */
	scannedDirectories: Map<string, string | undefined>;
};

type WatchedDirectory = {
	/** `undefined` while the directory is missing, and always on macOS. */
	readonly identity: string | undefined;
	readonly unsubscribe: () => void;
};

type ResolvedWatchTarget = Omit<WatchTarget, "path"> & { readonly path: string };

type ScanResult = {
	readonly hashes: Map<string, string>;
	readonly links: Map<string, string>;
	readonly allowedDirectories: Set<string>;
	/** Directories visited by the scan, i.e. the in-scope directory set, each with its identity. */
	readonly scannedDirectories: Map<string, string | undefined>;
};

const DEFAULT_DEBOUNCE_MS = 200;
const DEFAULT_CLOCK: WatchClock = {
	setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
	clearTimeout: (timer) => clearTimeout(timer),
};

/**
 * Hash-gates filesystem events. Targets are directories by design: watching a
 * file directly breaks when editors atomically rename a replacement over it.
 */
export class ConfigReloadWatchEngine {
	readonly #states: TargetState[];
	readonly #unsubscribes: Array<() => void> = [];
	#closeCompletion: Promise<void> | undefined;
	readonly #subscribe: WatchEventSource;
	readonly #onRealChange: (change: RealChange) => void;
	readonly #onError: (error: unknown, path: string) => void;
	readonly #hashFile: (path: string) => string;
	readonly #clock: WatchClock;
	readonly #debounceMs: number;
	readonly #pending = new Map<TargetState, Set<string> | null>();
	readonly #linkTrackers = new WeakMap<ResolvedWatchTarget, ConfigFileLinkTracker>();
	#timer: ReturnType<typeof setTimeout> | undefined;
	#closed = false;

	constructor(options: ConfigReloadWatchEngineOptions) {
		this.#subscribe = options.subscribe;
		this.#onRealChange = options.onRealChange;
		this.#onError = options.onError ?? (() => {});
		this.#hashFile = options.hashFile ?? hashFile;
		this.#clock = options.clock ?? DEFAULT_CLOCK;
		this.#debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
		const linkPolicy = { stat: options.statLinkTarget, uid: process.getuid?.() };
		const onLinkRefused = options.onLinkRefused ?? (() => {});
		this.#states = options.targets.map((target) => {
			const resolvedTarget = { ...target, path: resolve(target.path) };
			if (target.followConfigFileLinks && target.kind === "dir") {
				const tracker = new ConfigFileLinkTracker(resolvedTarget.path, linkPolicy, onLinkRefused);
				this.#linkTrackers.set(resolvedTarget, tracker);
			}
			const scan = this.#scan(resolvedTarget);
			return {
				target: resolvedTarget,
				hashes: scan.hashes,
				links: scan.links,
				allowedDirectories: scan.allowedDirectories,
				watchedDirectories: new Map<string, WatchedDirectory>(),
				scannedDirectories: scan.scannedDirectories,
			};
		});

		for (const state of this.#states) {
			this.#attach(state, false);
			this.#reconcileLinks(state, false);
		}
	}

	/**
	 * Subscribes to exactly the in-scope directories.
	 *
	 * A `dir-recursive` target used to hand its root to `fs.watch({recursive:true})`,
	 * which registers the entire subtree with the OS watcher (FSEvents on macOS).
	 * The target `filter` only discards events after delivery, so an extensions or
	 * skills directory containing `node_modules` still cost a full-subtree
	 * registration per session. The scan already knows which directories are in
	 * scope — it skips `node_modules`, `.git`, symlinks, and filtered paths — so
	 * watching that set directly gives identical coverage at a fraction of the
	 * OS-level cost.
	 *
	 * An inotify watch stays on the directory it was given, not on the path, so a directory that was replaced or has
	 * come back is watched again. A target that is missing is waited for, also by an engine that starts without it.
	 */
	#attach(state: TargetState, catchUp: boolean): void {
		const { path: root, kind } = state.target;
		// The root is always watched so that creations directly beneath it are seen.
		const wanted = kind === "dir-recursive" ? new Set([root, ...state.scannedDirectories.keys()]) : [root];
		for (const directory of wanted) {
			const identity = state.scannedDirectories.get(directory);
			const current = state.watchedDirectories.get(directory);
			if (current && current.identity === identity) {
				continue;
			}
			const missing = !state.scannedDirectories.has(directory);
			const unsubscribe = this.#subscribeDirectory(state, directory, catchUp || missing);
			if (!unsubscribe) continue;
			state.watchedDirectories.set(directory, { identity, unsubscribe });
			if (current) this.#release(directory, current.unsubscribe);
		}
	}

	#subscribeDirectory(state: TargetState, directory: string, catchUp: boolean): (() => void) | undefined {
		try {
			const unsubscribe = this.#subscribe(
				directory,
				(eventType, filename) => {
					this.#onEvent(state, eventType, filename, directory);
				},
				{
					recursive: false,
					entries: directory === state.target.path ? state.target.allowList : undefined,
					catchUp,
					statFallback: true,
				},
			);
			this.#unsubscribes.push(unsubscribe);
			return unsubscribe;
		} catch (error) {
			this.#reportError(error, directory);
			return undefined;
		}
	}

	#release(directory: string, unsubscribe: () => void): void {
		const index = this.#unsubscribes.indexOf(unsubscribe);
		if (index >= 0) {
			this.#unsubscribes.splice(index, 1);
		}
		try {
			unsubscribe();
		} catch (error) {
			this.#reportError(error, directory);
		}
	}

	/** Watches each followed link's target directory so a changed target raises the link path. */
	#reconcileLinks(state: TargetState, catchUp: boolean): void {
		this.#linkTrackers.get(state.target)?.reconcile(
			state.links,
			(directory) => this.#subscribeDirectory(state, directory, catchUp),
			(directory, unsubscribe) => this.#release(directory, unsubscribe),
		);
	}

	/** Drops subscriptions for directories that left scope (deleted or filtered out). */
	#detachMissing(state: TargetState): void {
		for (const [directory, { unsubscribe }] of [...state.watchedDirectories]) {
			if (directory === state.target.path || state.scannedDirectories.has(directory)) {
				continue;
			}
			state.watchedDirectories.delete(directory);
			this.#release(directory, unsubscribe);
		}
	}

	/**
	 * Marks the engine inert and cancels every subscription synchronously, then
	 * joins whatever native disposal those unsubscribers return. Repeated close()
	 * callers share that join. Dispatch already checks `#closed`, so stale events
	 * cannot start reload work while disposal is outstanding.
	 */
	close(): Promise<void> {
		if (this.#closed) {
			return this.#closeCompletion ?? Promise.resolve();
		}
		this.#closed = true;
		if (this.#timer) {
			this.#clock.clearTimeout(this.#timer);
			this.#timer = undefined;
		}
		const unsubscribes = this.#unsubscribes.splice(0);
		this.#closeCompletion = Promise.allSettled(unsubscribes.map(async (unsubscribe) => unsubscribe())).then(
			(results) => {
				const errors = results
					.filter((result): result is PromiseRejectedResult => result.status === "rejected")
					.map((result) => result.reason);
				if (errors.length > 0) {
					throw new AggregateError(errors, "Config watcher teardown failed");
				}
			},
		);
		return this.#closeCompletion;
	}

	getBaselineSnapshot(): ReadonlyMap<string, string> {
		const snapshot = new Map<string, string>();
		for (const state of this.#states) {
			for (const [path, hash] of state.hashes) {
				snapshot.set(path, hash);
			}
		}
		return snapshot;
	}

	#onEvent(state: TargetState, eventType: string, filename: string | null, watchedDirectory: string): void {
		if (this.#closed) {
			return;
		}
		const fromRoot = normalizeRelativePath(relative(state.target.path, watchedDirectory));
		// inotify names the watched directory itself when that directory is removed or moved away.
		const directoryMoved = eventType === "rename" && filename === basename(watchedDirectory);
		const directoryItself = filename === null || directoryMoved;
		const linkTracker = this.#linkTrackers.get(state.target);
		// A folder behind a linked config file may lie below the target without being in its scope.
		const behindLink = linkTracker?.watches(watchedDirectory) ?? false;
		if (directoryMoved) {
			linkTracker?.drop(watchedDirectory, (directory, unsubscribe) => this.#release(directory, unsubscribe));
		}
		if (directoryItself && (fromRoot === undefined || behindLink)) {
			this.#pending.set(state, null);
		} else if (this.#pending.get(state) !== null) {
			const affected = this.#pending.get(state) ?? new Set<string>();
			// Per-directory subscriptions report names relative to their own directory,
			// so re-anchor them to the target root before matching.
			const relPath = directoryItself
				? fromRoot
				: normalizeRelativePath(join(relative(state.target.path, watchedDirectory), filename));
			// A name may stand for a file or a directory, and a deleted path can no longer be asked which it was.
			if (
				relPath &&
				(this.#matches(state.target, relPath) ||
					this.#matchesDirectory(state.target, relPath) ||
					this.#isTracked(state, relPath))
			) {
				affected.add(relPath);
				this.#pending.set(state, affected);
			}
			for (const linkPath of linkTracker?.linksTo(state.links, watchedDirectory, filename ?? "") ?? []) {
				affected.add(relative(state.target.path, linkPath));
				this.#pending.set(state, affected);
			}
		}
		this.#schedule();
	}

	#schedule(): void {
		if (this.#timer) {
			this.#clock.clearTimeout(this.#timer);
		}
		this.#timer = this.#clock.setTimeout(() => {
			this.#timer = undefined;
			this.#evaluatePending();
		}, this.#debounceMs);
	}

	#evaluatePending(): void {
		if (this.#closed) {
			return;
		}
		const changes = new Map<string, { created: boolean; deleted: boolean }>();
		// Taken first: watching a directory again may raise an event at once, for the next evaluation.
		const pending = [...this.#pending];
		this.#pending.clear();
		for (const [state, affected] of pending) {
			this.#evaluateState(state, affected, changes);
		}
		if (changes.size > 0) {
			const changedPaths = [...changes.keys()].sort();
			this.#onRealChange({
				changedPaths,
				created: changedPaths.filter((path) => changes.get(path)?.created),
				deleted: changedPaths.filter((path) => changes.get(path)?.deleted),
			});
		}
	}

	#evaluateState(
		state: TargetState,
		affected: Set<string> | null,
		changes: Map<string, { created: boolean; deleted: boolean }>,
	): void {
		const previousHashes = new Map(state.hashes);
		const previousDirectories = new Set(state.allowedDirectories);
		const next = affected === null ? this.#scan(state.target) : this.#scanAffected(state.target, affected, state);

		if (affected === null) {
			state.hashes.clear();
			for (const [path, hash] of next.hashes) {
				state.hashes.set(path, hash);
			}
			state.links.clear();
			for (const [path, realPath] of next.links) {
				state.links.set(path, realPath);
			}
			state.allowedDirectories.clear();
			for (const path of next.allowedDirectories) {
				state.allowedDirectories.add(path);
			}
			state.scannedDirectories = next.scannedDirectories;
			this.#detachMissing(state);
			this.#attach(state, true);
			this.#reconcileLinks(state, true);
			this.#compare(previousHashes, previousDirectories, state.hashes, state.allowedDirectories, changes);
			return;
		}

		const prefixes = [...affected].map((relPath) => join(state.target.path, relPath));
		for (const map of [state.hashes, state.links]) {
			for (const path of [...map.keys()]) {
				if (prefixes.some((prefix) => isWithin(path, prefix))) {
					map.delete(path);
				}
			}
		}
		for (const path of [...state.allowedDirectories]) {
			if (prefixes.some((prefix) => isWithin(path, prefix))) {
				state.allowedDirectories.delete(path);
			}
		}
		for (const path of [...state.scannedDirectories.keys()]) {
			if (prefixes.some((prefix) => isWithin(path, prefix))) {
				state.scannedDirectories.delete(path);
			}
		}
		for (const [path, hash] of next.hashes) {
			state.hashes.set(path, hash);
		}
		for (const [path, realPath] of next.links) {
			state.links.set(path, realPath);
		}
		for (const path of next.allowedDirectories) {
			state.allowedDirectories.add(path);
		}
		for (const [path, identity] of next.scannedDirectories) {
			state.scannedDirectories.set(path, identity);
		}
		// A partial rescan can both create and remove directories in scope, so the
		// subscription set is reconciled in both directions here too.
		this.#detachMissing(state);
		this.#attach(state, true);
		this.#reconcileLinks(state, true);
		this.#compare(previousHashes, previousDirectories, state.hashes, state.allowedDirectories, changes);
	}

	#scanAffected(target: ResolvedWatchTarget, affected: Set<string>, state: TargetState): ScanResult {
		const result = emptyScanResult();
		for (const relPath of affected) {
			const absolutePath = join(target.path, relPath);
			this.#scanPath(target, absolutePath, relPath, result, state);
		}
		return result;
	}

	#scan(target: ResolvedWatchTarget): ScanResult {
		const result = emptyScanResult();
		this.#scanPath(target, target.path, "", result);
		return result;
	}

	#scanPath(
		target: ResolvedWatchTarget,
		absolutePath: string,
		relPath: string,
		result: ScanResult,
		state?: TargetState,
	): void {
		const fileInScope = !relPath || this.#matches(target, relPath);
		const directoryInScope = !relPath || this.#matchesDirectory(target, relPath);
		if (!fileInScope && !directoryInScope) {
			return;
		}
		let entry: Stats;
		try {
			// The target itself may be a link, such as an agent directory kept in a dotfiles repository.
			entry = relPath ? lstatSync(absolutePath) : statSync(absolutePath);
		} catch (error) {
			if (state && !isMissing(error)) {
				this.#reportError(error, absolutePath);
			}
			return;
		}
		if (entry.isDirectory() ? !directoryInScope : !fileInScope) {
			return;
		}
		if (entry.isSymbolicLink()) {
			// Only a followed config-file link is hashed; every other link, a
			// directory link included, stays out of scope.
			const realPath = relPath ? this.#linkTrackers.get(target)?.resolve(absolutePath) : undefined;
			if (realPath !== undefined) {
				result.links.set(absolutePath, realPath);
				this.#hashInto(result, absolutePath, realPath);
			}
			return;
		}
		if (entry.isFile()) {
			this.#hashInto(result, absolutePath, absolutePath);
			return;
		}
		if (!entry.isDirectory()) {
			return;
		}

		const dotDirectory = relPath !== "" && basename(relPath).startsWith(".");
		const explicitlyAllowedDirectory = relPath !== "" && this.#isExplicitlyAllowedDirectory(target, relPath);
		if (explicitlyAllowedDirectory) {
			result.allowedDirectories.add(absolutePath);
		}
		if (relPath && target.kind === "dir") {
			return;
		}
		if (dotDirectory && !explicitlyAllowedDirectory) {
			return;
		}
		// Recorded before descending: this is the set the OS watcher subscribes to.
		result.scannedDirectories.set(absolutePath, directoryIdentity(entry));
		try {
			for (const child of readdirSync(absolutePath, { withFileTypes: true })) {
				if (
					(child.isSymbolicLink() && !this.#linkTrackers.has(target)) ||
					child.name === "node_modules" ||
					child.name === ".git"
				) {
					continue;
				}
				const childRelPath = relPath ? join(relPath, child.name) : child.name;
				if (
					child.isDirectory() &&
					child.name.startsWith(".") &&
					!this.#isExplicitlyAllowedDirectory(target, childRelPath)
				) {
					continue;
				}
				this.#scanPath(target, join(absolutePath, child.name), childRelPath, result, state);
			}
		} catch (error) {
			this.#reportError(error, absolutePath);
		}
	}

	#hashInto(result: ScanResult, path: string, readPath: string): void {
		try {
			result.hashes.set(path, this.#hashFile(readPath));
		} catch (error) {
			this.#reportError(error, path);
		}
	}

	#compare(
		previousHashes: ReadonlyMap<string, string>,
		previousDirectories: ReadonlySet<string>,
		nextHashes: ReadonlyMap<string, string>,
		nextDirectories: ReadonlySet<string>,
		changes: Map<string, { created: boolean; deleted: boolean }>,
	): void {
		for (const [path, hash] of nextHashes) {
			const oldHash = previousHashes.get(path);
			if (oldHash !== hash) {
				changes.set(path, { created: oldHash === undefined, deleted: false });
			}
		}
		for (const path of previousHashes.keys()) {
			if (!nextHashes.has(path)) {
				changes.set(path, { created: false, deleted: true });
			}
		}
		for (const path of nextDirectories) {
			if (!previousDirectories.has(path)) {
				changes.set(path, { created: true, deleted: false });
			}
		}
		for (const path of previousDirectories) {
			if (!nextDirectories.has(path)) {
				changes.set(path, { created: false, deleted: true });
			}
		}
	}

	#matches(target: ResolvedWatchTarget, relPath: string): boolean {
		return this.#isWithinTarget(target, relPath) && (target.filter?.(relPath) ?? true);
	}

	#matchesDirectory(target: ResolvedWatchTarget, relPath: string): boolean {
		return this.#isWithinTarget(target, relPath) && ((target.directoryFilter ?? target.filter)?.(relPath) ?? true);
	}

	#isTracked(state: TargetState, relPath: string): boolean {
		const path = join(state.target.path, relPath);
		return state.hashes.has(path) || state.watchedDirectories.has(path);
	}

	#isWithinTarget(target: ResolvedWatchTarget, relPath: string): boolean {
		if (!target.kind.includes("recursive") && relPath.includes(sep)) {
			return false;
		}
		if (
			target.allowList &&
			!target.allowList.some((allowed) => relPath === allowed || relPath.startsWith(`${allowed}${sep}`))
		) {
			return false;
		}
		return true;
	}

	#isExplicitlyAllowedDirectory(target: ResolvedWatchTarget, relPath: string): boolean {
		return (
			target.allowList?.some((allowed) => relPath === allowed || relPath.startsWith(`${allowed}${sep}`)) ?? false
		);
	}

	#reportError(error: unknown, path: string): void {
		try {
			this.#onError(error, path);
		} catch {
			// Error reporting must not take down the watcher.
		}
	}
}

function emptyScanResult(): ScanResult {
	return { hashes: new Map(), links: new Map(), allowedDirectories: new Set(), scannedDirectories: new Map() };
}

/**
 * Tells a directory from another one now at the same path. The birth time is in it because a file system may give the
 * next directory the inode number of the removed one. A macOS watch follows the path, so nothing is told apart there.
 */
function directoryIdentity(entry: Stats): string | undefined {
	return process.platform === "darwin" ? undefined : `${entry.dev}:${entry.ino}:${entry.birthtimeMs}`;
}

function hashFile(path: string): string {
	return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function normalizeRelativePath(filename: string): string | undefined {
	if (isAbsolute(filename)) {
		return undefined;
	}
	const normalized = normalize(filename);
	return normalized === "." || normalized === ".." || normalized.startsWith(`..${sep}`) ? undefined : normalized;
}

function isWithin(path: string, prefix: string): boolean {
	return path === prefix || path.startsWith(`${prefix}${sep}`);
}

function isMissing(error: unknown): boolean {
	return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}
