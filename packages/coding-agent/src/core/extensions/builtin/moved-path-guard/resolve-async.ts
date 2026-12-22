import { access, lstat, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { RESOLUTION_TIMED_OUT, withResolutionDeadline } from "../../../tools/bounded-realpath.ts";
import {
	breadcrumbFile,
	fileIdentityAsync,
	type FolderReply,
	type MovedPath,
	readJsonFileAsync,
} from "./breadcrumb-trust.ts";
import { currentPathPlatform, type PathPlatform } from "./path-match.ts";
import { networkRoot } from "../../../../utils/network-root.ts";
import { offThisMachine } from "./resolve.ts";
import { resolveLocation } from "./resolve-location.ts";
import { leavesUnknown } from "./unknown-answer.ts";
import { failedReply, movedPathWalk, type ResolverStep } from "./walk.ts";

/** Each filesystem step of a probe; strictly below the guard's whole-call deadline, so one slow step cannot use it all. */
export const STEP_DEADLINE_MS = 500;

/** What one path's check found. Without `unknown` the check got every answer it needed. */
export interface PathCheck {
	readonly moved: MovedPath | undefined;
	readonly unknown: "location" | "lookup" | undefined;
}

export interface MovedPathProbe {
	check(path: string): Promise<PathCheck>;
	/** The move alone, for callers that only follow a path. */
	resolve(path: string): Promise<MovedPath | undefined>;
	/** Whether any filesystem step of this probe hit `STEP_DEADLINE_MS`. */
	readonly timedOut: boolean;
	/** After this, every remaining step is unknown without filesystem work (the call's deadline passed). */
	stop(): void;
	readonly stopped: boolean;
}

/**
 * Whether `path` exists: `false` only for a real absence (ENOENT, ENOTDIR), `undefined` when `access` is refused
 * (EACCES), so an unreadable `.git` keeps this process's last re-used answer (fifth review nit).
 */
export async function pathExists(path: string): Promise<boolean | undefined> {
	try {
		await access(path);
		return true;
	} catch (error) {
		if (leavesUnknown(error)) throw error;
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
		real = realpath(home).catch((error: unknown) => {
			if (!leavesUnknown(error)) return undefined;
			realHomes.delete(home);
			throw error;
		});
		realHomes.set(home, real);
	}
	return real;
}

/** The walked folder at its realpath plus the breadcrumb found there (senpi#2934); see `FolderReply`. */
async function folderAsync(dir: string, follow: boolean): Promise<FolderReply> {
	const own = await (follow ? stat : lstat)(dir);
	if (!own.isDirectory()) return { stats: own, bound: true, breadcrumbIdentity: undefined };
	const real = await realpath(dir);
	return { stats: await lstat(real), bound: true, breadcrumbIdentity: await fileIdentityAsync(breadcrumbFile(real)) };
}

/**
 * One walk step answered with the probe's own I/O; exported so a test can drive the walk step by step (senpi#2934).
 * `onUnknown` is called when the step has no answer, and `onTimeout` when it hit its deadline.
 */
export async function answer(
	step: ResolverStep,
	onUnknown: () => void,
	platform: PathPlatform,
	onTimeout: () => void = () => {},
): Promise<unknown> {
	// A moved data folder lies on this machine, so a network root or an unmounted automount needs no probe to be told
	// apart from one; a probe there would hold a filesystem pool thread for good (senpi#7157).
	if (step.op === "canonical" ? networkRoot(step.path, platform) : offThisMachine(step, platform))
		return failedReply(step);
	if (step.op === "canonical") {
		const location = await resolveLocation(step.path, platform, STEP_DEADLINE_MS, onTimeout);
		if (location === undefined) onUnknown();
		return location;
	}
	const io: Promise<unknown> =
		step.op === "json"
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
		onUnknown();
	} catch (error) {
		if (leavesUnknown(error)) onUnknown();
	}
	return failedReply(step);
}

const stepKey = (step: ResolverStep): string =>
	step.op === "json" ? `json\0${step.file}` : step.op === "home" ? "home" : `${step.op}\0${step.path}`;

/**
 * Resolution for one tool call (senpi#2898): the same walk as `findMovedPath`, with asynchronous, deadline-bounded
 * I/O, so a wedged mount never blocks the session loop. The paths of a call share the answers about their common
 * folders. A step without an answer makes the check of every path that needed it unknown (senpi#9424).
 */
export function createMovedPathProbe(platform: PathPlatform = currentPathPlatform()): MovedPathProbe {
	let timedOut = false;
	let stopped = false;
	const answers = new Map<string, Promise<{ readonly reply: unknown; readonly known: boolean }>>();
	const ask = (step: ResolverStep) => {
		const key = stepKey(step);
		let asked = answers.get(key);
		if (!asked) {
			let known = true;
			asked = answer(
				step,
				() => {
					known = false;
				},
				platform,
				() => {
					timedOut = true;
				},
			).then((reply) => ({ reply, known }));
			answers.set(key, asked);
		}
		return asked;
	};
	const check = async (path: string): Promise<PathCheck> => {
		let unknown: PathCheck["unknown"];
		const walk = movedPathWalk(path, platform);
		let step = walk.next();
		while (!step.done) {
			const { reply, known } = stopped ? { reply: failedReply(step.value), known: false } : await ask(step.value);
			if (!known) unknown ??= step.value.op === "canonical" ? "location" : "lookup";
			step = walk.next(reply);
		}
		return { moved: step.value, unknown };
	};
	return {
		check,
		resolve: async (path) => (await check(path)).moved,
		get timedOut() {
			return timedOut;
		},
		get stopped() {
			return stopped;
		},
		stop() {
			stopped = true;
		},
	};
}
