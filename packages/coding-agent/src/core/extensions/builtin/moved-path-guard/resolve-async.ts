import { access, lstat, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { RESOLUTION_TIMED_OUT, withResolutionDeadline } from "../../../tools/bounded-realpath.ts";
import { canonicalizeFilesystemPath } from "../../../tools/filesystem-policy.ts";
import {
	breadcrumbFile,
	fileIdentityAsync,
	type FolderReply,
	isAbsent,
	type MovedPath,
	readJsonFileAsync,
} from "./breadcrumb-trust.ts";
import { isTooLong, locationOfImpossibleName } from "./impossible-name.ts";
import { currentPathPlatform, type PathPlatform } from "./path-match.ts";
import { networkRoot } from "../../../../utils/network-root.ts";
import { offThisMachine } from "./resolve.ts";
import { failedReply, movedPathWalk, type ResolverStep } from "./walk.ts";

/** The one deadline of a tool call's check, whatever the number of paths it names. */
export const CALL_DEADLINE_MS = 2000;

/** Whether `path` exists. Any failure other than "nothing there" is thrown: the question stays open. */
export async function pathExists(path: string): Promise<boolean> {
	try {
		await access(path);
		return true;
	} catch (error) {
		if (isAbsent(error)) return false;
		throw error;
	}
}

const realHomes = new Map<string, Promise<string>>();

/** The realpath of the user's home, once per spelling per process (`os.homedir()` follows `$HOME`). */
function realHome(): Promise<string> {
	const home = homedir();
	let real = realHomes.get(home);
	if (!real) {
		real = realpath(home);
		real.catch(() => realHomes.delete(home));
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

async function location(path: string): Promise<string> {
	try {
		return await canonicalizeFilesystemPath(path);
	} catch (error) {
		const impossible = isTooLong(error) ? await locationOfImpossibleName(path) : undefined;
		if (impossible === undefined) throw error;
		return impossible;
	}
}

/**
 * One walk step answered with asynchronous I/O; exported so a test can drive the walk step by step (senpi#2934). A step
 * that fails throws: the only failures that are answers are a missing breadcrumb or `.git`, and a name no file system
 * can hold.
 */
export async function answer(step: ResolverStep, platform: PathPlatform): Promise<unknown> {
	// A moved data folder lies on this machine, so a network root or an unmounted automount is told apart from one without
	// a probe; a probe there would hold a filesystem pool thread for good (senpi#7157).
	if (step.op === "canonical" ? networkRoot(step.path, platform) : offThisMachine(step, platform))
		return failedReply(step);
	switch (step.op) {
		case "canonical":
			return location(step.path);
		case "json":
			return readJsonFileAsync(step.file);
		case "home":
			return realHome();
		case "folder":
			return folderAsync(step.path, step.follow);
		case "exists":
			return pathExists(step.path);
	}
}

const stepKey = (step: ResolverStep): string =>
	step.op === "json" ? `json\0${step.file}` : step.op === "home" ? "home" : `${step.op}\0${step.path}`;

/**
 * The check of one tool call's paths (senpi#2898): the same walk as `findMovedPath` with asynchronous I/O, so a wedged
 * mount never blocks the session loop. The paths share the answers about their common folders. It resolves to the move,
 * or to `undefined` when the path did not move, and rejects when a step has no answer (senpi#9424). The caller bounds
 * the wait.
 */
export function createMovedPathCheck(
	platform: PathPlatform = currentPathPlatform(),
): (path: string) => Promise<MovedPath | undefined> {
	const answers = new Map<string, Promise<unknown>>();
	const ask = (step: ResolverStep): Promise<unknown> => {
		const key = stepKey(step);
		const known = answers.get(key);
		if (known) return known;
		const asked = answer(step, platform);
		answers.set(key, asked);
		return asked;
	};
	return async (path) => {
		const walk = movedPathWalk(path, platform);
		let step = walk.next();
		while (!step.done) step = walk.next(await ask(step.value));
		return step.value;
	};
}

/** Where a moved `path` lives now. `answered` is false when the check failed or did not finish in time. */
export async function probeMovedPath(
	path: string,
): Promise<{ readonly answered: boolean; readonly moved: MovedPath | undefined }> {
	try {
		const moved = await withResolutionDeadline(createMovedPathCheck()(path), CALL_DEADLINE_MS);
		return moved === RESOLUTION_TIMED_OUT ? { answered: false, moved: undefined } : { answered: true, moved };
	} catch {
		return { answered: false, moved: undefined };
	}
}
