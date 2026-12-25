import { relative, sep } from "node:path";
import type { CwdVerdictCache } from "./cwd-verdict-cache.ts";
import { createModelCallHold } from "./model-call-hold.ts";
import { type Claim, FileOwnership, type Owner } from "./ownership.ts";
import { type RecordedWritesContext, settleRecordedWrites } from "./recorded-writes.ts";
import {
	defaultScheduleTimeout,
	type FileSignature,
	type FsAccess,
	sameSignature,
	type ScheduleTimeout,
} from "./scan-boundaries.ts";
import { createScanDeadline, DEFAULT_SCAN_TIMEOUT_MS, type ScanDeadline } from "./scan-budget.ts";
import { diffAndClaimScan, setEntry } from "./tracker-diff.ts";
import { createTrackerWindow } from "./tracker-window.ts";
import {
	type ChangedFile,
	type OpenWindowOptions,
	type ToolCallHold,
	type WrittenFilesChange,
	type WrittenFilesSelectResult,
	type WrittenFilesWindow,
} from "./window.ts";
import { escapesWorkspace, type ScanFs } from "./workspace-fs.ts";
import type { ScanSkipReason, ScannedFiles, WorkspaceScan } from "./workspace-scan.ts";

export interface WrittenFilesTrackerOptions {
	readonly cwd: string;
	readonly scan: (previous?: ScannedFiles, deadline?: ScanDeadline) => Promise<WorkspaceScan>;
	readonly stat: ScanFs["stat"];
	readonly realpath: FsAccess["realpath"];
	readonly enabled?: boolean;
	readonly timeoutMs?: number;
	readonly now?: () => number;
	readonly scheduleTimeout?: ScheduleTimeout;
	readonly cwdCache?: CwdVerdictCache;
	readonly cacheConfigKey?: string;
	readonly nearestGitRoot?: () => string | null;
}

const SKIPS_BEFORE_OFF = 3;

export class WrittenFilesTracker {
	readonly #cwd: string;
	readonly #scan: WrittenFilesTrackerOptions["scan"];
	readonly #stat: ScanFs["stat"];
	readonly #realpath: FsAccess["realpath"];
	readonly #timeoutMs: number;
	readonly #now: () => number;
	readonly #scheduleTimeout: ScheduleTimeout;
	readonly #cwdCache: CwdVerdictCache | undefined;
	readonly #cacheConfigKey: string | undefined;
	readonly #nearestGitRoot: () => string | null;
	readonly #hooked = new Map<string, FileSignature>();
	readonly #ownership = new FileOwnership();
	#queue: Promise<void> = Promise.resolve();
	#baseline: ScannedFiles | undefined;
	#skipped: ScanSkipReason | undefined;
	#skips = 0;
	#live = 0;
	#activeCells = 0;
	#disabled = false;

	constructor(options: WrittenFilesTrackerOptions) {
		this.#cwd = options.cwd;
		this.#scan = options.scan;
		this.#stat = options.stat;
		this.#realpath = options.realpath;
		this.#timeoutMs = options.timeoutMs ?? DEFAULT_SCAN_TIMEOUT_MS;
		this.#now = options.now ?? Date.now;
		this.#scheduleTimeout = options.scheduleTimeout ?? defaultScheduleTimeout;
		this.#cwdCache = options.cwdCache;
		this.#cacheConfigKey = options.cacheConfigKey;
		this.#nearestGitRoot = options.nearestGitRoot ?? (() => null);
		if (options.enabled === false) {
			this.#disabled = true;
		} else if (options.cwdCache?.get(options.cwd, options.cacheConfigKey)?.kind === "over_budget") {
			this.#disabled = true;
			this.#skipped = "over_budget";
		}
	}

	open(options: OpenWindowOptions = {}): WrittenFilesWindow {
		const scans = !this.#disabled && options.mayWrite !== false;
		this.#activeCells += 1;
		if (scans) this.#live += 1;
		const ready = !scans
			? Promise.resolve()
			: this.#live === 1
				? this.#enqueue(() => this.#recordBaseline())
				: this.#queue;
		const owner: Owner = { closed: false };
		return createTrackerWindow({
			ready,
			owner,
			ownership: this.#ownership,
			workspacePath: (absolutePath) => this.#workspacePath(absolutePath),
			endClaim: (path, claim, reported) => this.#endClaim(path, claim, reported),
			settle: (select, recorded) =>
				scans
					? this.#enqueue(() => this.#withHoldWatch((taken) => this.#compare(owner, select, taken, recorded)))
					: recorded.size === 0
						? Promise.resolve(
								this.#disabled
									? { kind: "off" }
									: { kind: "changed", selection: { listed: [], total: 0, hooks: false } },
							)
						: this.#enqueue(() =>
								this.#withHoldWatch((taken) => this.#settleRecorded(owner, select, taken, recorded)),
							),
			recordHooked: (absolutePath, still) => this.#record(absolutePath, still),
			onClose: () => {
				this.#activeCells -= 1;
				if (scans) this.#live -= 1;
				if (this.#live === 0) {
					this.#baseline = undefined;
					this.#skipped = undefined;
				}
				if (this.#activeCells === 0) this.#hooked.clear();
			},
		});
	}

	async noteHooked(absolutePath: string): Promise<void> {
		await this.#record(absolutePath, () => true);
	}

	async #record(absolutePath: string, still: () => boolean): Promise<void> {
		if (this.#activeCells === 0) return;
		const path = this.#workspacePath(absolutePath);
		if (path === undefined) return;
		const signature = await this.#stat(absolutePath);
		if (signature !== undefined && this.#activeCells > 0 && still()) this.#hooked.set(path, signature);
	}

	async holdForCall(absolutePath: string): Promise<ToolCallHold | undefined> {
		return await createModelCallHold(
			{ ...this.#recordedContext(), realpath: this.#realpath, noteHooked: (path) => this.noteHooked(path) },
			absolutePath,
		);
	}

	#endClaim(path: string, claim: Claim, reported: boolean): void {
		this.#ownership.endClaim(path);
		if (reported || claim.started) return;
		void this.#enqueue(async () => {
			const baseline = this.#baseline;
			const now = baseline?.files.get(path);
			if (baseline === undefined || now === undefined || !sameSignature(now, claim.advanced)) return;
			const files = new Map(baseline.files);
			setEntry(files, path, claim.before);
			this.#baseline = { ...baseline, files };
		});
	}

	#workspacePath(absolutePath: string): string | undefined {
		const inside = relative(this.#cwd, absolutePath);
		return inside === "" || escapesWorkspace(inside) ? undefined : inside.split(sep).join("/");
	}

	#recordedContext(): RecordedWritesContext {
		return {
			cwd: this.#cwd,
			ownership: this.#ownership,
			hooked: this.#hooked,
			stat: this.#stat,
			workspacePath: (path) => this.#workspacePath(path),
		};
	}

	#deadline(): ScanDeadline {
		return createScanDeadline(this.#timeoutMs, this.#now, this.#scheduleTimeout);
	}

	#settleRecorded(
		owner: Owner,
		select: Select,
		taken: ReadonlySet<string>,
		recorded: ReadonlySet<string>,
	): Promise<WrittenFilesChange> {
		return settleRecordedWrites(
			this.#recordedContext(),
			owner,
			select,
			taken,
			recorded,
			this.#deadline(),
			this.#disabled,
		);
	}

	async #recordBaseline(): Promise<void> {
		if (this.#live === 0 || this.#disabled) return;
		const scan = await this.#safeScan(undefined, this.#deadline());
		if (this.#live === 0) return;
		if (scan.kind === "skipped") {
			this.#baseline = undefined;
			this.#skip(scan.reason, scan.permanent === true, scan.refreshing !== true);
			return;
		}
		this.#skips = 0;
		this.#skipped = undefined;
		this.#baseline = { files: new Map(scan.files), head: scan.head, tracked: scan.tracked };
	}

	async #withHoldWatch(run: (taken: ReadonlySet<string>) => Promise<WrittenFilesChange>): Promise<WrittenFilesChange> {
		const holds = this.#ownership.watchHolds();
		try {
			return await run(holds.taken);
		} finally {
			holds.stop();
		}
	}

	async #compare(
		owner: Owner,
		select: Select,
		taken: ReadonlySet<string>,
		recorded: ReadonlySet<string>,
	): Promise<WrittenFilesChange> {
		const baseline = this.#baseline;
		if (baseline === undefined) {
			const reason = this.#skipped ?? "scan_failed";
			if (!this.#disabled && this.#live > 1 && reason !== "over_budget") await this.#recordBaseline();
			if (recorded.size > 0) return await this.#settleRecorded(owner, select, taken, recorded);
			return { kind: "unchecked", reason, disabled: this.#disabled };
		}
		const deadline = this.#deadline();
		const scan = await this.#safeScan(baseline, deadline);
		if (scan.kind === "skipped") {
			this.#baseline = undefined;
			this.#skip(scan.reason, scan.permanent === true, scan.refreshing !== true);
			if (recorded.size > 0) return await this.#settleRecorded(owner, select, taken, recorded);
			return { kind: "unchecked", reason: scan.reason, disabled: this.#disabled };
		}
		const settled = await diffAndClaimScan(this.#recordedContext(), baseline, scan, owner, select, taken, deadline);
		if (settled.kind === "over_budget") {
			this.#baseline = undefined;
			this.#skip("over_budget", false);
			if (recorded.size > 0) return await this.#settleRecorded(owner, select, taken, recorded);
			return { kind: "unchecked", reason: "over_budget", disabled: this.#disabled };
		}
		this.#skips = 0;
		this.#baseline = settled.nextBaseline;
		return settled.change;
	}

	#skip(reason: ScanSkipReason, permanent = false, counts = true): void {
		this.#skipped = reason;
		if (!counts) return;
		this.#skips += 1;
		if (reason !== "git_unavailable" && !permanent && this.#skips < SKIPS_BEFORE_OFF) return;
		this.#disabled = true;
		if (reason === "over_budget") {
			this.#cwdCache?.set(this.#cwd, { kind: "over_budget", gitRoot: this.#nearestGitRoot() }, this.#cacheConfigKey);
		}
	}

	async #safeScan(previous: ScannedFiles | undefined, deadline: ScanDeadline): Promise<WorkspaceScan> {
		try {
			return await this.#scan(previous, deadline);
		} catch {
			return { kind: "skipped", reason: "scan_failed" };
		}
	}

	#enqueue<Result>(task: () => Promise<Result>): Promise<Result> {
		const run = this.#queue.then(task);
		this.#queue = run.then(
			() => undefined,
			() => undefined,
		);
		return run;
	}
}

type Select = (changed: readonly ChangedFile[], deadline?: ScanDeadline) => Promise<WrittenFilesSelectResult>;
