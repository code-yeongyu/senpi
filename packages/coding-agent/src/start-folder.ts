import { existsSync, realpathSync } from "node:fs";
import { access, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { isBunBinary } from "./bun-global-launcher.ts";

/** The folder a program of ours works in, and the one it was started in; set only by {@link startInOwnFolder}. */
const WORK_FOLDER_ENV = "SENPI_START_WORK_FOLDER";
const OWN_FOLDER_ENV = "SENPI_START_OWN_FOLDER";

/** The entries whose first import is `valid-cwd.ts`, which moves the process to its working folder. */
const OWN_ENTRY = /^(?:cli|cli-main|host-supervisor|tool-child-main)\.[jt]s$/;

/** The runtime config file the bundle ships beside its programs. */
const RUNTIME_CONFIG = "runtime-config.toml";
const NO_ENV_FILE = "--no-env-file";

export interface StartOptions {
	readonly cwd?: string;
	readonly env: NodeJS.ProcessEnv;
}

export interface OwnFolderStart {
	readonly args: string[];
	readonly options: StartOptions;
}

/** The folder that holds one of our entries, and the runtime config file in it when the build shipped one. */
export interface OwnFolder {
	readonly path: string;
	readonly config: string | undefined;
}

/**
 * How to start `command args` when it runs one of our entries on Bun: in the entry's own folder and with the runtime
 * config file beside it, with the working folder handed over. Anything else is returned as it is.
 */
export function startInOwnFolder(command: string, args: readonly string[], options: StartOptions): OwnFolderStart {
	const entry = ownEntry(command, args);
	if (entry === undefined) return startIn(undefined, args, options);
	// Not the native spelling: on a mapped network drive that is the server's path, a poor folder to start in.
	const path = realpathSync(dirname(entry));
	const config = join(path, RUNTIME_CONFIG);
	return startIn({ path, config: existsSync(config) ? config : undefined }, args, options);
}

/** What {@link startInOwnFolder} looks up, for a caller that must not block; {@link startIn} takes it. */
export async function findOwnFolder(command: string, args: readonly string[]): Promise<OwnFolder | undefined> {
	const entry = ownEntry(command, args);
	if (entry === undefined) return undefined;
	const path = await realpath(dirname(entry));
	const config = join(path, RUNTIME_CONFIG);
	return access(config).then(
		() => ({ path, config }),
		() => ({ path, config: undefined }),
	);
}

export function startIn(own: OwnFolder | undefined, args: readonly string[], options: StartOptions): OwnFolderStart {
	if (own === undefined) return { args: [...args], options };
	const at = args.findIndex(isOwnEntry);
	const runtime = args.slice(0, at).filter((arg) => !isStartFlag(arg));
	return {
		args: [
			...runtime,
			NO_ENV_FILE,
			...(own.config === undefined ? [] : [`--config=${own.config}`]),
			...args.slice(at),
		],
		options: {
			cwd: own.path,
			env: {
				...options.env,
				[WORK_FOLDER_ENV]: options.cwd ?? process.cwd(),
				[OWN_FOLDER_ENV]: own.path,
			},
		},
	};
}

function ownEntry(command: string, args: readonly string[]): string | undefined {
	return runsOnBun(command) ? args.find(isOwnEntry) : undefined;
}

function isOwnEntry(arg: string): boolean {
	return isAbsolute(arg) && OWN_ENTRY.test(basename(arg));
}

/** Whether `arg` is a runtime flag that {@link startInOwnFolder} adds, not one a person chose. */
export function isStartFlag(arg: string): boolean {
	return arg === NO_ENV_FILE || (arg.startsWith("--config=") && basename(arg) === RUNTIME_CONFIG);
}

function runsOnBun(command: string): boolean {
	if (command === process.execPath) return process.versions.bun !== undefined && !isBunBinary;
	return /^bun(?:\.exe)?$/i.test(basename(command));
}

/**
 * The working folder handed to this process; it leaves the environment here. A copy that reached another process later,
 * which doesn't run in our folder, says nothing about that one.
 */
export function takeWorkFolder(env: NodeJS.ProcessEnv = process.env): string | undefined {
	const work = env[WORK_FOLDER_ENV];
	const own = env[OWN_FOLDER_ENV];
	delete env[WORK_FOLDER_ENV];
	delete env[OWN_FOLDER_ENV];
	if (work === undefined || own === undefined) return undefined;
	const here = realpathSync.native(process.cwd());
	if (here === realOrSelf(own)) return work;
	// Not where the hand-over says, yet in this program's folder: working here unnoticed would be wrong.
	if (here === realOrSelf(dirname(process.argv[1] ?? "")))
		console.error(`started in ${here} instead of ${work}; the working folder could not be taken over`);
	return undefined;
}

/** One spelling per folder, for comparing: Windows has several (case, short names, junctions). */
function realOrSelf(path: string): string {
	try {
		return realpathSync.native(path);
	} catch {
		return path;
	}
}
