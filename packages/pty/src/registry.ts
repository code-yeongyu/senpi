import {
	cleanupDetachedChildren,
	DEFAULT_DETACHED_EXIT_GRACE_MS,
	defaultKillProcess,
	getRuntimePlatform,
} from "./registry-detached.ts";
import {
	forceKillTerminalSession,
	isTerminalSessionExited,
	sessionIdPrefix,
	stopTerminalSession,
	waitForTerminalSessionStop,
} from "./registry-session.ts";
import type {
	MaybePromise,
	SessionRegistryCreateContext,
	SessionRegistryCreateOptions,
	SessionRegistryEntry,
	SessionRegistryOptions,
	SessionRegistrySession,
	SessionRegistrySweepOptions,
	StoredSessionRegistryEntry,
	TerminalSessionSignal,
} from "./registry-types.ts";

export { isTerminalSessionExited, sessionIdPrefix } from "./registry-session.ts";
export type {
	InitialSessionRegistryEntry,
	MaybePromise,
	SessionRegistryCreateContext,
	SessionRegistryCreateOptions,
	SessionRegistryEntry,
	SessionRegistryOptions,
	SessionRegistrySession,
	SessionRegistrySweepOptions,
	TerminalSessionSignal,
	TerminalSessionState,
	TrackedDetachedChild,
} from "./registry-types.ts";
export { SessionRegistryCapacityError } from "./registry-types.ts";

import { SessionRegistryCapacityError } from "./registry-types.ts";

const DEFAULT_MAX_SESSIONS = 32;
const DEFAULT_COMMAND = "bash";
const DEFAULT_STOP_EXIT_GRACE_MS = 5000;
const DEFAULT_FORCED_EXIT_GRACE_MS = 1000;
const MAX_STOP_EXIT_GRACE_MS = 2_147_483_647;

export class SessionRegistry<TSession extends SessionRegistrySession = SessionRegistrySession> {
	private readonly entries = new Map<string, StoredSessionRegistryEntry<TSession>>();
	private readonly idCounters = new Map<string, number>();
	private readonly createSession: ((options: SessionRegistryCreateContext) => MaybePromise<TSession>) | null;
	private readonly killProcess: (target: number, signal: TerminalSessionSignal) => void;
	private readonly now: () => number;
	private readonly platform: string;
	private sequence = 0;
	private pendingCreates = 0;
	readonly maxSessions: number;
	private readonly idScope: string | undefined;
	private readonly stopExitGraceMs: number;
	private readonly forcedExitGraceMs: number;
	private readonly detachedExitGraceMs: number;

	constructor(options: SessionRegistryOptions<TSession> = {}) {
		this.maxSessions = normalizeMaxSessions(options.maxSessions);
		if (options.idScope !== undefined && !/^[A-Za-z0-9]+$/.test(options.idScope))
			throw new Error("idScope must be letters and digits only.");
		this.idScope = options.idScope;
		this.stopExitGraceMs =
			options.stopExitGraceMs !== undefined &&
			Number.isFinite(options.stopExitGraceMs) &&
			options.stopExitGraceMs > 0
				? Math.min(options.stopExitGraceMs, MAX_STOP_EXIT_GRACE_MS)
				: DEFAULT_STOP_EXIT_GRACE_MS;
		this.forcedExitGraceMs = normalizeGraceMs(options.forcedExitGraceMs, DEFAULT_FORCED_EXIT_GRACE_MS);
		this.detachedExitGraceMs = normalizeGraceMs(options.detachedExitGraceMs, DEFAULT_DETACHED_EXIT_GRACE_MS);
		this.createSession = options.createSession ?? null;
		this.killProcess = options.killProcess ?? defaultKillProcess;
		this.now = options.now ?? Date.now;
		this.platform = options.platform ?? getRuntimePlatform();

		for (const initial of options.initialSessions ?? []) {
			this.addEntry(initial.id, initial.session, initial.command ?? initial.session.command ?? DEFAULT_COMMAND);
		}
		void this.sweepExited();
	}

	get size(): number {
		return this.entries.size;
	}

	list(): readonly SessionRegistryEntry<TSession>[] {
		this.refreshExitedStates();
		return [...this.entries.values()].sort((left, right) => left.createdAt - right.createdAt);
	}

	get(id: string): SessionRegistryEntry<TSession> | null {
		const entry = this.entries.get(id);
		if (!entry) return null;
		entry.lastUsedAt = this.timestamp();
		this.refreshEntryState(entry);
		return entry;
	}

	async create(options: SessionRegistryCreateOptions<TSession> = {}): Promise<SessionRegistryEntry<TSession>> {
		this.refreshExitedStates();
		if (this.liveEntryCount() + this.pendingCreates >= this.maxSessions) {
			throw new SessionRegistryCapacityError(this.maxSessions);
		}
		this.pendingCreates += 1;
		try {
			await this.enforceCapacityForCreate();
			const command = options.command ?? options.session?.command ?? DEFAULT_COMMAND;
			const id = this.allocateId(command);
			const session =
				options.session ??
				(await this.createSessionWithFactory({
					id,
					command,
					args: options.args,
					cwd: options.cwd,
					env: options.env,
					cols: options.cols,
					rows: options.rows,
				}));
			return this.addEntry(id, session, command);
		} finally {
			this.pendingCreates -= 1;
		}
	}

	async sweepExited(options: SessionRegistrySweepOptions = {}): Promise<readonly string[]> {
		this.refreshExitedStates();
		const sweptIds: string[] = [];
		for (const entry of this.entries.values()) {
			if (entry.state !== "exited") continue;
			await this.cleanupDetachedChildren(entry);
			sweptIds.push(entry.id);
			if (options.remove) await this.evict(entry);
		}
		return sweptIds;
	}

	async stop(id: string): Promise<boolean> {
		const entry = this.entries.get(id);
		if (!entry) return false;
		if (entry.stopPromise) return entry.stopPromise;
		entry.stopPromise = this.stopEntry(entry);
		return entry.stopPromise;
	}

	async stopAll(): Promise<void> {
		const errors = await this.stopEntries();
		if (errors.length > 0) throw new AggregateError(errors, "Failed to stop one or more terminal sessions.");
	}

	async teardown(): Promise<void> {
		const errors = await this.stopEntries();
		// Dropping an entry is the registry forgetting the process exists, so no entry
		// leaves here without having been escalated to SIGKILL first.
		for (const entry of [...this.entries.values()]) {
			try {
				this.refreshEntryState(entry);
				if (entry.state !== "exited") await this.forceKillEntry(entry);
			} catch (error) {
				errors.push(error);
			} finally {
				this.removeEntry(entry.id);
			}
		}
		if (errors.length > 0) throw new AggregateError(errors, "Failed to teardown one or more terminal sessions.");
	}

	private async stopEntries(): Promise<unknown[]> {
		const results = await Promise.allSettled([...this.entries.keys()].map((id) => this.stop(id)));
		return results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
	}

	private async createSessionWithFactory(options: SessionRegistryCreateContext): Promise<TSession> {
		if (!this.createSession) {
			throw new Error("Cannot create terminal session: SessionRegistry requires a createSession factory.");
		}
		return this.createSession(options);
	}

	private addEntry(id: string, session: TSession, command: string): SessionRegistryEntry<TSession> {
		const timestamp = this.timestamp();
		const exited = isTerminalSessionExited(session);
		const entry: StoredSessionRegistryEntry<TSession> = {
			id,
			command,
			session,
			createdAt: timestamp,
			lastUsedAt: timestamp,
			state: exited ? "exited" : "live",
			exitedAt: exited ? timestamp : null,
			unsubscribeExit: null,
			stopPromise: null,
			detachedCleanupPromise: null,
			evictionPromise: null,
			forceKilled: false,
		};
		entry.unsubscribeExit =
			session.onExit?.(() => {
				void this.handleSessionExit(id);
			}) ?? null;
		this.entries.set(id, entry);
		this.observeId(id);
		return entry;
	}

	private async handleSessionExit(id: string): Promise<void> {
		const entry = this.entries.get(id);
		if (!entry) return;
		this.markExited(entry);
		await this.cleanupDetachedChildren(entry);
	}

	private liveEntryCount(): number {
		let count = 0;
		for (const entry of this.entries.values()) {
			if (entry.state !== "exited") count += 1;
		}
		return count;
	}

	/**
	 * Free slots until this create's reservation fits. Everything is counted again after each wait: another create can
	 * reserve a slot meanwhile, and a slot that is already being freed is waited for instead of evicting one more session.
	 */
	private async enforceCapacityForCreate(): Promise<void> {
		for (;;) {
			this.refreshExitedStates();
			const overflow = this.entries.size + this.pendingCreates - this.maxSessions;
			if (overflow <= 0) return;
			const evictions = [...this.entries.values()].flatMap((entry) => entry.evictionPromise ?? []);
			const entry = overflow > evictions.length ? this.findLeastRecentlyUsedExited() : null;
			if (entry) await this.evict(entry);
			else if (evictions.length === 0) throw new SessionRegistryCapacityError(this.maxSessions);
			// A failed eviction is its owner's error; this create then finds the entry unclaimed and tries it itself.
			else await Promise.race(evictions).catch(() => undefined);
		}
	}

	/** Clean up an exited entry and drop it. Concurrent callers share one run; a failed run can be tried again. */
	private evict(entry: StoredSessionRegistryEntry<TSession>): Promise<void> {
		entry.evictionPromise ??= this.evictOnce(entry);
		return entry.evictionPromise;
	}

	private async evictOnce(entry: StoredSessionRegistryEntry<TSession>): Promise<void> {
		try {
			await this.cleanupDetachedChildren(entry);
			// Forgetting the session must not strand what it left running in its process group (senpi#6201).
			await entry.session.stopLeftover?.();
			this.removeEntry(entry.id);
		} catch (error) {
			entry.detachedCleanupPromise = null;
			entry.evictionPromise = null;
			throw error;
		}
	}

	/** The least recently used exited entry that no eviction has claimed. */
	private findLeastRecentlyUsedExited(): StoredSessionRegistryEntry<TSession> | null {
		let selected: StoredSessionRegistryEntry<TSession> | null = null;
		for (const entry of this.entries.values()) {
			if (entry.state !== "exited" || entry.evictionPromise) continue;
			if (!selected || entry.lastUsedAt < selected.lastUsedAt) selected = entry;
			else if (selected.lastUsedAt === entry.lastUsedAt && entry.createdAt < selected.createdAt) selected = entry;
		}
		return selected;
	}

	private async stopEntry(entry: StoredSessionRegistryEntry<TSession>): Promise<boolean> {
		this.refreshEntryState(entry);
		let stopError: unknown = undefined;
		let hasStopError = false;
		const cleanupErrors: unknown[] = [];
		try {
			if (entry.state !== "exited") {
				await stopTerminalSession(entry.session);
				const graceMs = Math.max(this.stopExitGraceMs, entry.session.stopLookupMs ?? 0);
				if (await waitForTerminalSessionStop(entry.session, graceMs)) this.markExited(entry);
				else await this.forceKillEntry(entry);
			} else {
				await entry.session.stopLeftover?.();
				await entry.session.settlePrograms?.(this.stopExitGraceMs);
			}
		} catch (error) {
			stopError = error;
			hasStopError = true;
		} finally {
			try {
				await this.cleanupDetachedChildren(entry);
			} catch (error) {
				cleanupErrors.push(error);
			}
			try {
				await entry.session.stopLeftover?.();
			} catch (error) {
				cleanupErrors.push(error);
			}
		}
		if (hasStopError && cleanupErrors.length > 0) {
			throw new AggregateError([stopError, ...cleanupErrors], "Session stop and detached cleanup failed.");
		}
		if (hasStopError) throw stopError;
		if (cleanupErrors.length > 0) {
			throw cleanupErrors.length === 1
				? cleanupErrors[0]
				: new AggregateError(cleanupErrors, "Session teardown cleanup failed.");
		}
		return true;
	}

	/**
	 * SIGKILL a session that outlived the graceful stop. Only a session that even
	 * survives the forced signal (or exposes no way to be signalled) stays
	 * `stopping`; everything else settles as `exited`.
	 */
	private async forceKillEntry(entry: StoredSessionRegistryEntry<TSession>): Promise<void> {
		if (!entry.forceKilled) {
			entry.forceKilled = true;
			const delivered = await forceKillTerminalSession(entry.session);
			if (delivered && (await waitForTerminalSessionStop(entry.session, this.forcedExitGraceMs))) {
				this.markExited(entry);
				return;
			}
		}
		if (isTerminalSessionExited(entry.session)) {
			this.markExited(entry);
			return;
		}
		entry.state = "stopping";
		entry.exitedAt = null;
	}

	private async cleanupDetachedChildren(entry: StoredSessionRegistryEntry<TSession>): Promise<void> {
		if (entry.detachedCleanupPromise) return entry.detachedCleanupPromise;
		entry.detachedCleanupPromise = this.cleanupDetachedChildrenOnce(entry.session);
		return entry.detachedCleanupPromise;
	}

	private async cleanupDetachedChildrenOnce(session: TSession): Promise<void> {
		await cleanupDetachedChildren(session, this.platform, this.killProcess, this.detachedExitGraceMs);
	}

	private refreshExitedStates(): void {
		for (const entry of this.entries.values()) this.refreshEntryState(entry);
	}

	private refreshEntryState(entry: StoredSessionRegistryEntry<TSession>): void {
		if (entry.state === "exited") return;
		if (isTerminalSessionExited(entry.session)) this.markExited(entry);
	}

	private markExited(entry: StoredSessionRegistryEntry<TSession>): void {
		if (entry.state === "exited") return;
		entry.state = "exited";
		entry.exitedAt = this.timestamp();
	}

	private removeEntry(id: string): void {
		const entry = this.entries.get(id);
		if (!entry) return;
		entry.unsubscribeExit?.();
		this.entries.delete(id);
	}

	private allocateId(command: string): string {
		const commandPrefix = sessionIdPrefix(command);
		const prefix = this.idScope === undefined ? commandPrefix : `${commandPrefix}_${this.idScope}`;
		let next = (this.idCounters.get(prefix) ?? 0) + 1;
		while (this.entries.has(`${prefix}_${next}`)) next += 1;
		this.idCounters.set(prefix, next);
		return `${prefix}_${next}`;
	}

	private observeId(id: string): void {
		const match = /^(.*)_(\d+)$/.exec(id);
		if (!match) return;
		const prefix = match[1];
		const value = Number.parseInt(match[2] ?? "", 10);
		if (!prefix || !Number.isFinite(value)) return;
		this.idCounters.set(prefix, Math.max(this.idCounters.get(prefix) ?? 0, value));
	}

	private timestamp(): number {
		this.sequence += 1;
		return this.now() * 1000 + this.sequence;
	}
}

function normalizeGraceMs(value: number | undefined, fallback: number): number {
	if (value === undefined || !Number.isFinite(value) || value < 0) return fallback;
	return Math.min(value, MAX_STOP_EXIT_GRACE_MS);
}

function normalizeMaxSessions(value: number | undefined): number {
	if (value === undefined) return DEFAULT_MAX_SESSIONS;
	if (!Number.isFinite(value) || value < 1) throw new Error("maxSessions must be a positive finite number.");
	return Math.trunc(value);
}
