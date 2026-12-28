import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { withTranscriptLock } from "./session-file-lock.ts";

interface DeferredAppendHooks {
	/** False once the manager moved to another session: like the first header write, the drain stops there. */
	current(): boolean;
	/** Runs under the lock before every write; a throw fails the drain and keeps the lines. */
	beforeWrite(): void;
	failed(error: unknown): void;
}

/**
 * Transcript lines a synchronous append could not write because an asynchronous writer of the same session manager
 * held the transcript lock: the tail of its first header write (it counts as flushed before its lock is released) or
 * of a header adoption. Any other holder still refuses the append. The synchronous append can neither wait for that writer nor refuse (it failed
 * the turn, oh-my-openagent#17070), so its line is taken here and appended in order once every writer of that manager has
 * released the lock. `committed()` waits for that append and rejects while any line is unwritten. A failed append
 * keeps its lines; the next synchronous append writes them ahead of its own entry.
 */
export class DeferredAppends {
	private lines: string[] = [];
	private draining: Promise<void> | undefined;
	private failure: unknown;
	readonly file: string;
	readonly sessionId: string;
	/** The session manager these lines belong to: only its own transcript writers are waited for. */
	private readonly owner: object;
	private readonly hooks: DeferredAppendHooks;

	constructor(file: string, sessionId: string, owner: object, hooks: DeferredAppendHooks) {
		this.file = file;
		this.sessionId = sessionId;
		this.owner = owner;
		this.hooks = hooks;
	}

	get scheduled(): boolean {
		return this.draining !== undefined;
	}

	defer(line: string): void {
		this.lines.push(line);
		// drain() always awaits before it can clear `draining`, so this assignment never outlives the drain.
		this.draining ??= this.drain();
	}

	backlog(): string {
		return this.lines.map((line) => `${line}\n`).join("");
	}

	/** Every unwritten line reached the file: a synchronous append wrote the backlog, or a rewrite wrote everything. */
	absorbed(): void {
		this.lines = [];
		this.failure = undefined;
	}

	async committed(): Promise<void> {
		while (this.draining !== undefined) await this.draining;
		if (this.lines.length > 0) {
			throw new Error(
				"transcript_not_committed: entries written behind this process's own transcript writer are not in the session file",
				{
					cause: this.failure,
				},
			);
		}
	}

	private async drain(): Promise<void> {
		try {
			// A line deferred while the lock is being released finds `draining` still set; the loop takes it.
			while (this.lines.length > 0 && this.hooks.current()) {
				await withTranscriptLock(this.file, (assertHeld) => this.write(assertHeld), {
					owner: this.owner,
					afterOwner: true,
				});
			}
			this.failure = undefined;
		} catch (error) {
			this.failure = error;
			this.hooks.failed(error);
		}
		// Synchronous with the last check above: no line can be queued between it and the end of the drain.
		this.draining = undefined;
	}

	private async write(assertHeld: () => Promise<void>): Promise<void> {
		while (this.lines.length > 0 && this.hooks.current()) {
			await assertHeld();
			this.hooks.beforeWrite();
			const batch = this.lines.slice();
			const handle = await open(this.file, constants.O_WRONLY | constants.O_APPEND);
			try {
				await handle.writeFile(batch.map((line) => `${line}\n`).join(""));
			} finally {
				await handle.close();
			}
			this.lines.splice(0, batch.length);
		}
	}
}
