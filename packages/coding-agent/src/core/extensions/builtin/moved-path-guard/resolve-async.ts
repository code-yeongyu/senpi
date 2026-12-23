import { homedir } from "node:os";
import { dirname, join, parse, relative, resolve, sep } from "node:path";
import { MachineOpError } from "@code-yeongyu/senpi-machine-ops";
import { RESOLUTION_TIMED_OUT, withResolutionDeadline } from "../../../tools/bounded-realpath.ts";
import {
	breadcrumbFile,
	fileIdentityAsync,
	type FolderReply,
	isAbsent,
	type MovedPath,
	readJsonFileAsync,
} from "./breadcrumb-trust.ts";
import { isTooLong, locationOfImpossibleName } from "./impossible-name.ts";
import { type CallLookups, createCallLookups, type Lookup } from "./lookups.ts";
import { networkPathProblem } from "./network-paths.ts";
import { currentPathPlatform, type PathPlatform } from "./path-match.ts";
import { networkRoot } from "../../../../utils/network-root.ts";
import { offThisMachine } from "./resolve.ts";
import { failedReply, movedFolderWalk, movedPathWalk, type ResolverStep } from "./walk.ts";

/** The one deadline of a tool call's check, whatever the number of paths it names. */
export const CALL_DEADLINE_MS = 2000;

/** Whether `path` exists. Any failure other than "nothing there" is thrown: the question stays open. */
async function pathExists(path: string, ask: Lookup): Promise<boolean> {
	try {
		return await ask("access", path);
	} catch (error) {
		if (isAbsent(error)) return false;
		throw error;
	}
}

const realHomes = new Map<string, string>();

/** The realpath of the user's home, once per spelling per process (`os.homedir()` follows `$HOME`). */
async function realHome(ask: Lookup): Promise<string> {
	const home = homedir();
	const known = realHomes.get(home);
	if (known !== undefined) return known;
	// Only an answer is kept: a lookup that hangs must not become what every later call waits for.
	const real = await ask("realpath", home);
	realHomes.set(home, real);
	return real;
}

/** The walked folder at its realpath plus the breadcrumb found there (senpi#2934); see `FolderReply`. */
async function folderAsync(dir: string, follow: boolean, ask: Lookup): Promise<FolderReply> {
	const own = await ask(follow ? "stat" : "lstat", dir);
	if (!own.directory) return { stats: own, bound: true, breadcrumbIdentity: undefined };
	const real = await ask("realpath", dir);
	const breadcrumbIdentity = await fileIdentityAsync(breadcrumbFile(real), ask);
	return { stats: await ask("lstat", real), bound: true, breadcrumbIdentity };
}

const isClosed = (error: unknown): boolean => (error as { code?: unknown } | null)?.code === "EACCES";

/**
 * The folder that keeps this user from `path`, when it belongs to another user (senpi#9424). The moved folders are the
 * user's own and do not lie in there, so the folder's own place decides. `undefined` when the user could open the way
 * himself: then the question stays open.
 */
async function closedByOther(path: string, ask: Lookup): Promise<string | undefined> {
	for (let dir = dirname(path); ; dir = dirname(dir)) {
		try {
			// Below a closed folder nothing answers, so the first one that does is the closed one.
			const { uid } = await ask("stat", dir);
			return process.getuid !== undefined && uid !== process.getuid() ? dir : undefined;
		} catch (error) {
			if (!isClosed(error) || dir === dirname(dir)) throw error;
		}
	}
}

async function location(path: string, ask: Lookup): Promise<string> {
	try {
		return await ask("canonical", path);
	} catch (error) {
		if (isClosed(error)) {
			const closed = await closedByOther(path, ask);
			if (closed !== undefined) return join(await ask("canonical", closed), relative(closed, path));
		}
		const impossible = isTooLong(error) ? await locationOfImpossibleName(path, ask) : undefined;
		if (impossible === undefined) throw error;
		return impossible;
	}
}

/** The breadcrumb or marker at `file`; one behind another user's closed folder is none of this user's. */
async function trustedFile(file: string, ask: Lookup): Promise<unknown> {
	try {
		return await readJsonFileAsync(file, ask);
	} catch (error) {
		if (isClosed(error) && (await closedByOther(file, ask)) !== undefined) return undefined;
		throw error;
	}
}

/** Whether this computer has a folder the desktop moved, through the probe's own lookups (senpi#9445). */
async function hasMovedFolderOn(platform: PathPlatform, ask: Lookup): Promise<boolean> {
	const walk = movedFolderWalk(platform);
	let step = walk.next();
	while (!step.done) step = walk.next(await answer(step.value, platform, ask));
	return step.value;
}

/**
 * One walk step answered with asynchronous I/O; exported so a test can drive the walk step by step (senpi#2934). A step
 * that fails throws: the only failures that are answers are a missing breadcrumb or `.git`, a name no file system can
 * hold, and a folder another user has closed.
 */
export async function answer(
	step: ResolverStep,
	platform: PathPlatform,
	ask: Lookup,
	hasMovedFolder: () => Promise<boolean> = () => hasMovedFolderOn(platform, ask),
): Promise<unknown> {
	// A moved data folder lies on this machine, so a network root or an unmounted automount is told apart from one without
	// a probe; a probe there would hold a filesystem pool thread for good (senpi#7157).
	if (step.op === "canonical" ? networkRoot(step.path, platform) : offThisMachine(step, platform))
		return failedReply(step);
	switch (step.op) {
		case "canonical": {
			const canonical = await location(step.path, ask);
			// A local link can lead onto the network too (senpi#9445).
			const network = await networkPathProblem([canonical], hasMovedFolder, platform);
			if (network) throw new MachineOpError("policy_denied", network.why);
			return canonical;
		}
		case "json":
			return trustedFile(step.file, ask);
		case "home":
			return realHome(ask);
		case "folder":
			return folderAsync(step.path, step.follow, ask);
		case "exists":
			return pathExists(step.path, ask);
	}
}

const stepKey = (step: ResolverStep): string =>
	step.op === "json" ? `json\0${step.file}` : step.op === "home" ? "home" : `${step.op}\0${step.path}`;

/** The names in `path` below `root`. */
const namesBelow = (root: string, path: string): string[] =>
	path
		.slice(root.length)
		.split(process.platform === "win32" ? /[\\/]/ : "/")
		.filter((name) => name !== "" && name !== ".");

/** Whether a `..` comes after a name; before one there is no link it could leave. */
const goesUp = (path: string): boolean => namesBelow(parse(path).root, path).indexOf("..") > 0;

/** The check of one tool call's paths. */
export interface MovedPathProbe {
	/**
	 * The move, or `undefined` when the path did not move. Rejects when a step has no answer (senpi#9424). A `guess` that
	 * is too long to look up as a whole is looked up as far as it exists (senpi#9517).
	 */
	resolve(path: string, guess?: boolean): Promise<MovedPath | undefined>;
	/** Whether the path exists; `false` too when that has no answer, so that `resolve` decides. */
	exists(path: string): Promise<boolean>;
	/** Whether this computer has a folder the desktop moved; a lookup that fails or runs out of time rejects. */
	hasMovedFolder(): Promise<boolean>;
	/** The path whose lookup the check waits for. */
	waitsFor(): string | undefined;
	/** Ends the check, and the helper process if it needed one. */
	close(): void;
}

/**
 * The same walk as `findMovedPath` with asynchronous I/O, so a wedged mount never blocks the session loop (senpi#2898).
 * The paths share the answers about their common folders. The caller bounds the wait and closes the check.
 */
export function createMovedPathProbe(
	platform: PathPlatform = currentPathPlatform(),
	lookups: CallLookups = createCallLookups(),
): MovedPathProbe {
	const { ask, waitsFor, close } = lookups;
	let movedFolder: Promise<boolean> | undefined;
	/** Whether this computer has a moved folder, read through the same lookups and bounded by the call's deadline. */
	const hasMovedFolder = (): Promise<boolean> => {
		movedFolder ??= withResolutionDeadline(hasMovedFolderOn(platform, ask), CALL_DEADLINE_MS).then((found) => {
			if (found === RESOLUTION_TIMED_OUT)
				throw new MachineOpError(
					"policy_denied",
					`the check for a folder that moved did not finish within ${CALL_DEADLINE_MS / 1000} seconds`,
				);
			return found;
		});
		return movedFolder;
	};
	const answers = new Map<string, Promise<unknown>>();
	const shared = (step: ResolverStep): Promise<unknown> => {
		const key = stepKey(step);
		const known = answers.get(key);
		if (known) return known;
		const asked = answer(step, platform, ask, hasMovedFolder);
		answers.set(key, asked);
		return asked;
	};
	/** `path` as the kernel takes it: a `..` leaves the folder the names before it lead to, links followed (senpi#9448). */
	const followed = async (path: string): Promise<string> => {
		const { root } = parse(path);
		let at = root;
		for (const name of namesBelow(root, path)) {
			if (name !== "..") at = join(at, name);
			// A network root has no answer here and keeps its text.
			else at = dirname(((await shared({ op: "canonical", path: at })) as string | undefined) ?? at);
		}
		return at;
	};
	/**
	 * Where a guess leads that can be too long to look up as a whole, and the first folder on the way there that does not
	 * exist. Up to that one links are followed, and a `..` is folded at once: kept, it would make a path to an existing
	 * folder too long to look up. The names after it stay as written and count all the same: after a move the old folders
	 * are gone, and only their names tell that they moved. A `..` that leaves the missing folder ends that, since the
	 * command may make the folder first.
	 */
	const locationOfGuess = async (path: string): Promise<{ location: string; missing?: string }> => {
		const { root } = parse(path);
		let at = root;
		let missing: string | undefined;
		for (const name of namesBelow(root, path)) {
			if (name === "..") {
				if (missing === undefined) at = await followed(at + sep + name);
				else {
					if (at === missing) missing = undefined;
					at = dirname(at);
				}
				continue;
			}
			at = join(at, name);
			if (missing !== undefined) continue;
			const exists = await shared({ op: "exists", path: at }).catch((error: unknown) => {
				// The canonical step below answers these two or throws.
				if (isClosed(error) || isTooLong(error)) return false;
				throw error;
			});
			if (exists === false) at = missing = (await shared({ op: "canonical", path: at })) as string;
		}
		if (missing !== undefined) return { location: at, missing };
		// A path that is not on this machine has no answer and keeps its text.
		return { location: ((await shared({ op: "canonical", path: at })) as string | undefined) ?? at };
	};
	const whereMoved = async (
		walk: ReturnType<typeof movedPathWalk>,
		guess: boolean,
	): Promise<MovedPath | undefined> => {
		// Kept for this path only: the other paths of the call read their breadcrumbs themselves.
		let missing: string | undefined;
		const reply = async (step: ResolverStep): Promise<unknown> => {
			const isMissing = (): boolean =>
				step.op === "json" && missing !== undefined && step.file.startsWith(missing + sep);
			if (isMissing()) return undefined;
			try {
				return await shared(step);
			} catch (error) {
				if (!guess || !isTooLong(error) || (step.op !== "canonical" && step.op !== "json")) throw error;
				const found = await locationOfGuess(step.op === "json" ? step.file : step.path);
				missing = found.missing;
				if (step.op === "canonical") return found.location;
				// The breadcrumb's own name can be what makes the path too long.
				if (isMissing()) return undefined;
				throw error;
			}
		};
		let step = walk.next();
		while (!step.done) step = walk.next(await reply(step.value));
		return step.value;
	};
	return {
		resolve: async (path, guess = false) => {
			// Programs that tidy a path first see the folded text, the kernel sees the other: neither may have moved.
			const asKernel = guess ? async (text: string) => (await locationOfGuess(text)).location : followed;
			for (const reading of goesUp(path) ? [resolve, asKernel] : [resolve]) {
				const moved = await whereMoved(movedPathWalk(await reading(path), platform), guess);
				if (moved) return moved;
			}
			return undefined;
		},
		exists: (path) => pathExists(path, ask).catch(() => false),
		hasMovedFolder,
		waitsFor,
		close,
	};
}
