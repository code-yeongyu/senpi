import { isAbsolute, join, relative, sep } from "node:path";
import { type CwdVerdictCache, nearestGitRoot } from "./cwd-verdict-cache.ts";
import { parseNameStatus, parseStatus } from "./git-status-parse.ts";
import { PrivateIndex, type PrivateIndexState } from "./private-index.ts";
import {
	defaultScheduleTimeout,
	type FileSignature,
	type GitOutcome,
	type RunGit,
	type ScheduleTimeout,
} from "./scan-boundaries.ts";
import {
	createScanDeadline,
	DEFAULT_SCAN_PATH_LIMIT,
	DEFAULT_SCAN_TIMEOUT_MS,
	type ScanDeadline,
} from "./scan-budget.ts";
import { diffArgs, inScanScope, statusArgs } from "./scan-command.ts";
import { scanSignatures } from "./scan-signatures.ts";
import { resolveScanMode, type ScanMode } from "./scan-mode.ts";
import { excludedDirectories } from "./source-file.ts";
import type { ScanFs } from "./workspace-fs.ts";

const INITIAL_HEAD = "(initial)";
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

export type ScanSkipReason = "git_unavailable" | "over_budget" | "scan_failed";

export interface ScannedFiles {
	readonly files: ReadonlyMap<string, FileSignature>;
	readonly head: string | undefined;
	readonly tracked: ReadonlySet<string>;
}

export type WorkspaceScan =
	| ({ readonly kind: "files" } & ScannedFiles)
	| {
			readonly kind: "skipped";
			readonly reason: ScanSkipReason;
			readonly permanent?: boolean;
			/** The private index's first refresh was still running when the scan's budget ended; not a strike. */
			readonly refreshing?: boolean;
	  };

export interface WorkspaceScannerOptions {
	readonly cwd: string;
	readonly artifactsDir: string;
	readonly git: RunGit;
	readonly fs: ScanFs;
	readonly timeoutMs?: number;
	readonly pathLimit?: number;
	readonly exclude?: readonly string[];
	readonly cacheConfigKey?: string;
	readonly now?: () => number;
	readonly scheduleTimeout?: ScheduleTimeout;
	readonly cwdCache?: CwdVerdictCache;
	readonly nearestGitRoot?: () => string | null;
}

export class WorkspaceScanner {
	readonly #cwd: string;
	readonly #cacheConfigKey: string | undefined;
	readonly #scratchDir: string;
	readonly #artifactsPrefix: string | undefined;
	readonly #runGit: RunGit;
	readonly #fs: ScanFs;
	readonly #timeoutMs: number;
	readonly #pathLimit: number;
	readonly #exclude: readonly string[];
	readonly #now: () => number;
	readonly #scheduleTimeout: ScheduleTimeout;
	readonly #cwdCache: CwdVerdictCache | undefined;
	readonly #nearestGitRoot: () => string | null;
	#mode: ScanMode | undefined;
	#index: PrivateIndex | undefined;
	#scratchReady = false;

	constructor(options: WorkspaceScannerOptions) {
		this.#cwd = options.cwd;
		this.#cacheConfigKey = options.cacheConfigKey;
		this.#scratchDir = join(options.artifactsDir, "written-files-scan");
		const inside = relative(options.cwd, options.artifactsDir);
		this.#artifactsPrefix =
			inside === "" || inside.startsWith("..") || isAbsolute(inside) ? undefined : `${inside.split(sep).join("/")}/`;
		this.#runGit = options.git;
		this.#fs = options.fs;
		this.#timeoutMs = options.timeoutMs ?? DEFAULT_SCAN_TIMEOUT_MS;
		this.#pathLimit = options.pathLimit ?? DEFAULT_SCAN_PATH_LIMIT;
		this.#exclude = options.exclude ?? [];
		this.#now = options.now ?? Date.now;
		this.#scheduleTimeout = options.scheduleTimeout ?? defaultScheduleTimeout;
		this.#cwdCache = options.cwdCache;
		this.#nearestGitRoot = options.nearestGitRoot ?? (() => nearestGitRoot(options.cwd));
	}

	async scan(previous?: ScannedFiles, sharedDeadline?: ScanDeadline): Promise<WorkspaceScan> {
		const deadline = sharedDeadline ?? createScanDeadline(this.#timeoutMs, this.#now, this.#scheduleTimeout);
		let mode = this.#mode;
		if (mode === undefined) {
			const cached = this.#cwdCache?.get(this.#cwd, this.#cacheConfigKey);
			if (cached?.kind === "over_budget") return { kind: "skipped", reason: "over_budget", permanent: true };
			const resolved = await resolveScanMode({
				cwd: this.#cwd,
				deadline,
				cached,
				git: (args, until) => this.#git(args, until),
				cwdCache: this.#cwdCache,
				cacheConfigKey: this.#cacheConfigKey,
				nearestGitRoot: this.#nearestGitRoot,
			});
			if (typeof resolved === "string") return { kind: "skipped", reason: resolved };
			mode = resolved;
			this.#mode = mode;
			if (mode.kind === "repository" && mode.index !== undefined) {
				this.#index = new PrivateIndex({
					cwd: this.#cwd,
					sourceIndex: mode.index,
					scratchDir: this.#scratchDir,
					git: this.#runGit,
					refreshArgs: statusArgs(mode.prefix, this.#exclude, true),
				});
			}
		}
		const scanFs = this.#fs.beginScan?.() ?? this.#fs;
		return mode.kind === "repository"
			? this.#scanRepository(mode.prefix, previous, deadline, scanFs)
			: this.#scanPlain(deadline, scanFs);
	}

	close(): void {
		this.#index?.close();
	}

	async #scanRepository(
		prefix: string,
		previous: ScannedFiles | undefined,
		deadline: ScanDeadline,
		scanFs: ScanFs,
	): Promise<WorkspaceScan> {
		const indexState = await this.#prepareIndex(deadline);
		if (indexState?.kind === "refreshing") return { kind: "skipped", reason: "over_budget", refreshing: true };
		const indexFile = indexState?.kind === "ready" ? indexState.indexFile : undefined;
		const usingPrivateIndex = indexFile !== undefined;
		const status = await this.#git(
			statusArgs(prefix, this.#exclude, usingPrivateIndex),
			deadline,
			indexFile,
			usingPrivateIndex,
		);
		if (status.kind !== "ok") return { kind: "skipped", reason: skipReason(status) };
		const { head, untracked, tracked, untrackedFromIndex } = parseStatus(status.stdout);
		const committed: string[] = [];
		const previousHead = previous?.head;
		if (previousHead !== undefined && head !== undefined && head !== previousHead && head !== INITIAL_HEAD) {
			const since = previousHead === INITIAL_HEAD ? EMPTY_TREE : previousHead;
			const diff = await this.#git(
				diffArgs(prefix, this.#exclude, usingPrivateIndex, since, head),
				deadline,
				indexFile,
			);
			if (diff.kind === "over_budget") return { kind: "skipped", reason: "over_budget" };
			if (diff.kind === "ok") {
				const { added, deleted } = parseNameStatus(diff.stdout);
				committed.push(...added);
				untrackedFromIndex.push(...deleted);
			}
		}
		const inWorkspace = (paths: readonly string[]) =>
			paths.flatMap((path) => (inScanScope(path, prefix, this.#exclude) ? [path.slice(prefix.length)] : []));
		const gone = new Set(inWorkspace(untrackedFromIndex));
		const listed = new Set(inWorkspace(tracked));
		const unlisted = [...new Set([...inWorkspace(committed), ...(previous?.tracked ?? [])])].filter(
			(path) => !gone.has(path) && !listed.has(path),
		);
		const indexed = await this.#indexed(unlisted, deadline, indexFile);
		if (indexed === "over_budget") return { kind: "skipped", reason: "over_budget" };
		const trackedHere = [...listed, ...unlisted.filter((path) => indexed.has(path))];
		return scanSignatures([...inWorkspace(untracked), ...trackedHere], head, new Set(trackedHere), deadline, scanFs, {
			cwd: this.#cwd,
			exclude: this.#exclude,
			artifactsPrefix: this.#artifactsPrefix,
			pathLimit: this.#pathLimit,
		});
	}

	async #prepareIndex(deadline: ScanDeadline): Promise<PrivateIndexState | undefined> {
		return this.#index === undefined ? undefined : await this.#index.prepare(deadline);
	}

	async #indexed(
		paths: readonly string[],
		deadline: ScanDeadline,
		indexFile: string | undefined,
	): Promise<ReadonlySet<string> | "over_budget"> {
		if (paths.length === 0) return new Set();
		if (paths.length > this.#pathLimit) return "over_budget";
		const listed = await this.#git(
			["--literal-pathspecs", "ls-files", "-z", "--cached", "--", ...paths],
			deadline,
			indexFile,
		);
		if (listed.kind === "over_budget") return "over_budget";
		return new Set(listed.kind === "ok" ? listed.stdout.split("\0").filter((path) => path !== "") : []);
	}

	async #scanPlain(deadline: ScanDeadline, scanFs: ScanFs): Promise<WorkspaceScan> {
		if (!this.#scratchReady) {
			const created = await this.#git(["init", "--quiet", this.#scratchDir], deadline);
			if (created.kind !== "ok") return plainSkip(created);
			this.#scratchReady = true;
		}
		const listed = await this.#git(
			[
				`--git-dir=${join(this.#scratchDir, ".git")}`,
				`--work-tree=${this.#cwd}`,
				"ls-files",
				"-z",
				"--others",
				"--exclude-standard",
				...excludedDirectories().map((directory) => `--exclude=${directory}/`),
				...this.#exclude.flatMap((entry) => [`--exclude=/${entry}/`, `--exclude=/${entry}`]),
			],
			deadline,
		);
		if (listed.kind !== "ok") return plainSkip(listed);
		const result = await scanSignatures(listed.stdout.split("\0"), undefined, new Set(), deadline, scanFs, {
			cwd: this.#cwd,
			exclude: this.#exclude,
			artifactsPrefix: this.#artifactsPrefix,
			pathLimit: this.#pathLimit,
		});
		if (result.kind === "skipped" && result.reason === "over_budget") {
			return { kind: "skipped", reason: "over_budget", permanent: true };
		}
		return result;
	}

	#git(args: readonly string[], deadline: ScanDeadline, indexFile?: string, allowLocks = false): Promise<GitOutcome> {
		const left = deadline.remainingMs();
		if (left <= 0) return Promise.resolve({ kind: "over_budget" });
		return this.#runGit(args, {
			cwd: this.#cwd,
			timeoutMs: left,
			...(indexFile === undefined ? {} : { indexFile }),
			...(allowLocks ? { allowLocks: true } : {}),
		});
	}
}

function skipReason(outcome: Exclude<GitOutcome, { kind: "ok" }>): ScanSkipReason {
	if (outcome.kind === "unavailable") return "git_unavailable";
	return outcome.kind === "over_budget" ? "over_budget" : "scan_failed";
}

function plainSkip(outcome: Exclude<GitOutcome, { kind: "ok" }>): WorkspaceScan {
	const reason = skipReason(outcome);
	return reason === "over_budget" ? { kind: "skipped", reason, permanent: true } : { kind: "skipped", reason };
}
