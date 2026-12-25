import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import {
	COPY_STATE_VERSION,
	copyIndexPreservingTime,
	copySharedIndexes,
	INDEX_COPY_NAME,
	INDEX_STATE_NAME,
	readCopyState,
	readIndexFile,
	removeCopyLock,
	writeCopyState,
} from "./index-copy.ts";
import { type FileSignature, type GitOutcome, type RunGit, sameSignature } from "./scan-boundaries.ts";
import type { ScanDeadline } from "./scan-budget.ts";

/**
 * The scanner's own copy of a repository's index (senpi#9700). Git keeps its stat cache and untracked cache in the
 * index, so a copy the scanner may write keeps both across scans while the user's index stays untouched. The copy
 * keeps the source index's modification time: git treats entries written in the same second as the index as racily
 * clean and re-hashes them, which is what keeps a same-second edit visible.
 */
const REFRESH_TIMEOUT_MS = 120_000;

export type PrivateIndexState =
	| { readonly kind: "ready"; readonly indexFile: string }
	| { readonly kind: "absent" }
	| { readonly kind: "refreshing" };

export interface PrivateIndexOptions {
	readonly cwd: string;
	readonly sourceIndex: string;
	readonly scratchDir: string;
	readonly git: RunGit;
	readonly refreshArgs: readonly string[];
}

interface ActiveRefresh {
	readonly abort: AbortController;
	promise: Promise<void>;
}

export class PrivateIndex {
	readonly #cwd: string;
	readonly #sourceIndex: string;
	readonly #scratchDir: string;
	readonly #copyPath: string;
	readonly #statePath: string;
	readonly #git: RunGit;
	readonly #refreshArgs: readonly string[];
	#loaded = false;
	#copied: FileSignature | undefined;
	#refreshed = false;
	#refresh: ActiveRefresh | undefined;
	#stopping: Promise<void> | undefined;
	#stopCount = 0;
	#closed = false;

	constructor(options: PrivateIndexOptions) {
		this.#cwd = options.cwd;
		this.#sourceIndex = options.sourceIndex;
		this.#scratchDir = options.scratchDir;
		this.#copyPath = join(options.scratchDir, INDEX_COPY_NAME);
		this.#statePath = join(options.scratchDir, INDEX_STATE_NAME);
		this.#git = options.git;
		this.#refreshArgs = options.refreshArgs;
	}

	/** Readies the copy for one scan: copies a changed source index, waits for its first refresh within the scan's budget. */
	async prepare(deadline: ScanDeadline): Promise<PrivateIndexState> {
		if (this.#closed) return { kind: "absent" };
		if (!this.#loaded) await this.#load();
		if (this.#stopping !== undefined) {
			const stopped = await deadline.race(this.#stopping);
			if (stopped.kind === "timeout") return { kind: "refreshing" };
		}
		// Scans of one scanner never overlap: WrittenFilesTracker chains them on one queue, so no scan git is running.
		if (this.#refresh === undefined) await removeCopyLock(this.#copyPath);
		const source = await readIndexFile(this.#sourceIndex);
		if (source === undefined) {
			this.#stopRefresh();
			this.#copied = undefined;
			this.#refreshed = false;
			return { kind: "absent" };
		}
		if (this.#copied === undefined || !sameSignature(this.#copied, source.signature)) {
			const stopped = this.#stopRefresh();
			if (stopped !== undefined) {
				const waited = await deadline.race(stopped);
				if (waited.kind === "timeout") return { kind: "refreshing" };
				await removeCopyLock(this.#copyPath);
			}
			const copied = await this.#copyStable(deadline);
			if (copied !== "ok") return { kind: copied === "closed" ? "absent" : "refreshing" };
		} else if (!this.#refreshed && this.#refresh === undefined) {
			this.#startRefresh();
		}
		const refreshing = this.#refresh;
		if (refreshing !== undefined) {
			const waited = await deadline.race(refreshing.promise);
			if (waited.kind === "timeout") return { kind: "refreshing" };
		}
		if (this.#closed || this.#copied === undefined) return { kind: "absent" };
		return { kind: "ready", indexFile: this.#copyPath };
	}

	/** Ends the refresh process the session started; the copy stays as git left it. */
	close(): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#stopRefresh();
	}

	async #load(): Promise<void> {
		this.#loaded = true;
		const state = await readCopyState(this.#statePath);
		if (state === undefined || state.sourceIndex !== this.#sourceIndex) return;
		if ((await readIndexFile(this.#copyPath)) === undefined) return;
		this.#copied = state.signature;
		this.#refreshed = state.refreshed;
	}

	async #copyStable(deadline: ScanDeadline): Promise<"ok" | "refreshing" | "closed"> {
		await mkdir(this.#scratchDir, { recursive: true });
		for (;;) {
			if (this.#closed) return "closed";
			if (deadline.expired()) return "refreshing";
			const before = await readIndexFile(this.#sourceIndex);
			if (before === undefined) return "refreshing";
			await copyIndexPreservingTime(this.#sourceIndex, this.#copyPath, before);
			const after = await readIndexFile(this.#sourceIndex);
			if (after === undefined || !sameSignature(before.signature, after.signature)) continue;
			await copySharedIndexes(this.#sourceIndex, this.#scratchDir);
			await writeCopyState(this.#statePath, this.#scratchDir, {
				version: COPY_STATE_VERSION,
				sourceIndex: this.#sourceIndex,
				signature: before.signature,
				refreshed: false,
			});
			this.#copied = before.signature;
			this.#refreshed = false;
			this.#startRefresh();
			return "ok";
		}
	}

	#startRefresh(): void {
		if (this.#closed) return;
		const abort = new AbortController();
		const active: ActiveRefresh = { abort, promise: Promise.resolve() };
		active.promise = this.#runRefresh(active, abort.signal);
		this.#refresh = active;
	}

	async #runRefresh(active: ActiveRefresh, signal: AbortSignal): Promise<void> {
		let outcome: GitOutcome;
		try {
			outcome = await this.#git(this.#refreshArgs, {
				cwd: this.#cwd,
				timeoutMs: REFRESH_TIMEOUT_MS,
				indexFile: this.#copyPath,
				allowLocks: true,
				discardOutput: true,
				unref: true,
				signal,
			});
		} catch {
			outcome = { kind: "exit", code: -1 };
		}
		if (this.#refresh !== active) return;
		this.#refresh = undefined;
		this.#refreshed = true;
		const copied = this.#copied;
		if (outcome.kind !== "ok" || copied === undefined) return;
		await writeCopyState(this.#statePath, this.#scratchDir, {
			version: COPY_STATE_VERSION,
			sourceIndex: this.#sourceIndex,
			signature: copied,
			refreshed: true,
		});
	}

	#stopRefresh(): Promise<void> | undefined {
		const active = this.#refresh;
		if (active !== undefined) {
			this.#refresh = undefined;
			active.abort.abort();
			const id = ++this.#stopCount;
			const settled = active.promise.then(
				() => undefined,
				() => undefined,
			);
			this.#stopping = settled.then(() => {
				if (this.#stopCount === id) this.#stopping = undefined;
			});
		}
		return this.#stopping;
	}
}
