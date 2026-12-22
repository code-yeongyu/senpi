import { access, lstat, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { RESOLUTION_TIMED_OUT, withResolutionDeadline } from "../../../tools/bounded-realpath.ts";
import { canonicalizeFilesystemPath } from "../../../tools/filesystem-policy.ts";
import type { MovedBreadcrumb } from "./breadcrumb.ts";
import {
	breadcrumbFile,
	fileIdentityAsync,
	type FolderReply,
	type MovedPath,
	readJsonFileAsync,
} from "./breadcrumb-trust.ts";
import { knownPrefixKeys, prefixKey } from "./known-moves.ts";
import { currentPathPlatform, type PathPlatform } from "./path-match.ts";
import { networkRoot } from "../../../../utils/network-root.ts";
import { offThisMachine } from "./resolve.ts";
import { failedReply, movedPathWalk, type ResolverStep } from "./walk.ts";

/** Each filesystem step of a probe; strictly below the guard's whole-call deadline, so one slow step cannot use it all. */
export const STEP_DEADLINE_MS = 500;

export interface MovedPathProbe {
	resolve(path: string): Promise<MovedPath | undefined>;
	/** Whether any filesystem step of this probe hit `STEP_DEADLINE_MS`. */
	readonly timedOut: boolean;
	/** Whether `resolve(path)` got every answer in time. Without that, no result means unknown, not "not moved". */
	verified(path: string): boolean;
	/** `path` as given, plus its canonical spelling when the lookup got that far. */
	spellings(path: string): readonly string[];
	/** Whether `path` lies under a listed prefix this probe found re-used (its own `.git`): never moved. */
	cleared(path: string): boolean;
	/** After this, every remaining step answers `failedReply` without filesystem work (the call's deadline passed). */
	stop(): void;
	readonly stopped: boolean;
}

/**
 * Whether `path` exists: `false` only for a real absence (ENOENT, ENOTDIR), `undefined` when `access` fails any
 * other way (EACCES, EIO, ...), so an unreadable `.git` keeps this process's last re-used answer (fifth review nit).
 */
export async function pathExists(path: string): Promise<boolean | undefined> {
	try {
		await access(path);
		return true;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException)?.code;
		return code === "ENOENT" || code === "ENOTDIR" ? false : undefined;
	}
}

const realHomes = new Map<string, Promise<string | undefined>>();

/** The realpath of the user's home, once per spelling per process (`os.homedir()` follows `$HOME`). */
function realHome(): Promise<string | undefined> {
	const home = homedir();
	let real = realHomes.get(home);
	if (!real) {
		real = realpath(home).catch(() => undefined);
		realHomes.set(home, real);
	}
	return real;
}

/** The user's home as spelled and, when it answers within one step deadline, its realpath. */
export async function homeSpellingsAsync(): Promise<readonly string[]> {
	const real = await withResolutionDeadline(realHome(), STEP_DEADLINE_MS);
	return typeof real === "string" ? [homedir(), real] : [homedir()];
}

/** The walked folder at its realpath plus the breadcrumb found there (senpi#2934); see `FolderReply`. */
async function folderAsync(dir: string, follow: boolean): Promise<FolderReply> {
	const own = await (follow ? stat : lstat)(dir);
	if (!own.isDirectory()) return { stats: own, bound: true, breadcrumbIdentity: undefined };
	const real = await realpath(dir);
	return { stats: await lstat(real), bound: true, breadcrumbIdentity: await fileIdentityAsync(breadcrumbFile(real)) };
}

/** One walk step answered with the probe's own I/O; exported so a test can drive the walk step by step (senpi#2934). */
export async function answer(step: ResolverStep, onTimeout: () => void, platform: PathPlatform): Promise<unknown> {
	// `canonical` keeps its out-of-process automount resolution (#7158); every other probe of such a path would hold a
	// filesystem pool thread for good (senpi#7157), so it is answered without one. A network root is never probed at all.
	if (step.op === "canonical" ? networkRoot(step.path, platform) : offThisMachine(step, platform))
		return failedReply(step);
	const io: Promise<unknown> =
		step.op === "canonical"
			? canonicalizeFilesystemPath(step.path)
			: step.op === "json"
				? readJsonFileAsync(step.file)
				: step.op === "home"
					? realHome()
					: step.op === "folder"
						? folderAsync(step.path, step.follow)
						: pathExists(step.path);
	try {
		const reply = await withResolutionDeadline(io, STEP_DEADLINE_MS);
		if (reply !== RESOLUTION_TIMED_OUT) return reply;
		onTimeout();
		return failedReply(step);
	} catch {
		return failedReply(step);
	}
}

/**
 * Resolution for one tool call (senpi#2898): the same walk as `findMovedPath`, with asynchronous, deadline-bounded
 * I/O (`canonicalizeFilesystemPath`), so a wedged mount never blocks the session loop. A step whose I/O fails or
 * times out gets `failedReply`; resolution never throws into the tool call, and the probe records a timeout.
 */
export function createMovedPathProbe(platform: PathPlatform = currentPathPlatform()): MovedPathProbe {
	let timedOut = false;
	let stopped = false;
	const reused = new Set<string>();
	const complete = new Set<string>();
	const canonicals = new Map<string, string>();
	const onReused = (oldRoot: string, breadcrumb: MovedBreadcrumb, prefix: readonly string[]) =>
		reused.add(prefixKey(oldRoot, breadcrumb, prefix));
	return {
		get timedOut() {
			return timedOut;
		},
		get stopped() {
			return stopped;
		},
		stop() {
			stopped = true;
		},
		verified: (path) => complete.has(path),
		spellings: (path) => [path, ...(canonicals.has(path) ? [canonicals.get(path) as string] : [])],
		cleared(path) {
			return knownPrefixKeys(path, platform).some((key) => reused.has(key));
		},
		async resolve(path) {
			const walk = movedPathWalk(path, platform, onReused);
			let inTime = true;
			const onTimeout = () => {
				timedOut = true;
				inTime = false;
			};
			let step = walk.next();
			while (!step.done) {
				if (stopped) inTime = false;
				const reply = stopped ? failedReply(step.value) : await answer(step.value, onTimeout, platform);
				if (step.value.op === "canonical" && typeof reply === "string" && !canonicals.has(path))
					canonicals.set(path, reply);
				step = walk.next(reply);
			}
			if (inTime) complete.add(path);
			return step.value;
		},
	};
}
