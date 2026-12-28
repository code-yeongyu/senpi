import { AsyncLocalStorage } from "node:async_hooks";
import { constants } from "node:fs";
import { readdir, stat, type FileHandle } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { hasFunctions, realmRegistry } from "@earendil-works/pi-realm-registry";
import { MachineOpError } from "../errors.ts";
import { canonicalizeFilesystemPath } from "../policy/filesystem.ts";
import { isMissingPathError, RESOLUTION_TIMED_OUT } from "./bounded-realpath.ts";
import { FILESYSTEM_ANSWER_DEADLINE_MS, FilesystemNotAnsweringError, openAnswered } from "./filesystem-answer.ts";
import type { FileIdentityText } from "./lookup-helper.ts";
import { answerOffPool } from "./off-pool-lookup.ts";

interface IdentityDirectoryScope {
	current(): string | undefined;
	run<T>(dir: string, fn: () => T): T;
}
const serviceDirectory = realmRegistry<IdentityDirectoryScope>(
	"senpi.machine-ops.identity-directory.v1",
	() => {
		const scope = new AsyncLocalStorage<string>();
		return { current: () => scope.getStore(), run: (dir, fn) => scope.run(dir, fn) };
	},
	(value): value is IdentityDirectoryScope => hasFunctions(value, ["current", "run"]),
);

/** The authenticated service's state directory adds protection; it never replaces local roots. */
export function withDeviceIdentityDirectory<T>(dir: string | undefined, run: () => T): T {
	return dir ? serviceDirectory.run(dir, run) : run();
}

function names(): string[] {
	const home = process.env.HOME || homedir();
	const service = serviceDirectory.current();
	return [
		join(home, ".omo/device-identity.json"),
		join(home, ".omo/device-service/device-identity.json"),
		join(home, ".config/typevault/identity.json"),
		...(process.env.XDG_CONFIG_HOME ? [join(process.env.XDG_CONFIG_HOME, "typevault/identity.json")] : []),
		...(process.env.OMO_DEVICE_SERVICE_STATE_DIR
			? [join(process.env.OMO_DEVICE_SERVICE_STATE_DIR, "device-identity.json")]
			: []),
		...(service ? [join(service, "device-identity.json")] : []),
	];
}

/** Directories that hold nothing but identity state, refused as whole subtrees. The shared `$HOME/.omo` parent is not
 * one: its ordinary descendants stay walkable and only its identity files are protected (senpi#9375). */
export function identityDirectories(): string[] {
	const shared = resolve(process.env.HOME || homedir(), ".omo");
	return [...new Set(names().map((name) => resolve(dirname(name))))].filter((dir) => dir !== shared);
}

function variant(name: string, base: string): boolean {
	const device = base === "device-identity.json";
	const stem = device ? "device-identity" : "identity";
	if (device && name === "device-identity.pending") return true;
	const suffix = name.startsWith(`${base}.`)
		? name.slice(base.length + 1)
		: name.startsWith(`${stem}.`)
			? name.slice(stem.length + 1)
			: "";
	return (
		/^(?:pending|tmp|bak|backup|old|prev(?:ious)?|rotat(?:e|ed|ion))(?:[.-].*)?$/.test(suffix) ||
		/^\d+[.-].*tmp$/.test(suffix) ||
		/^\d+\.tmp$/.test(suffix) ||
		name === `${base}~`
	);
}

async function* protectedNames(target: string, includeRotations: boolean): AsyncGenerator<string> {
	for (const base of new Set(names())) {
		yield base;
		const dir = dirname(base);
		const name = basename(base);
		if (name === "device-identity.json") yield join(dir, "device-identity.pending");
		const requested = basename(target);
		if (variant(requested, name)) yield join(dir, requested);
		if (!includeRotations) continue;
		// A hard link need not resemble the identity at all. Enroll existing rotation
		// siblings by directory entry, without opening an identity or reading its contents.
		let entries: string[];
		try {
			entries = await readdir(dir);
		} catch (error) {
			if (isMissingPathError(error)) continue;
			throw error;
		}
		for (const entry of entries) if (entry !== requested && variant(entry, name)) yield join(dir, entry);
	}
}

export async function identityFilesForNativeSearch(): Promise<string[]> {
	const paths: string[] = [];
	for await (const path of protectedNames("", true)) paths.push(path);
	return paths;
}

/** Device and inode, which name one file whatever path leads to it. */
interface FileIdentity {
	readonly dev: bigint;
	readonly ino: bigint;
}

const identityText = async (path: string): Promise<FileIdentityText> => {
	const { dev, ino } = await stat(path, { bigint: true });
	return { dev: String(dev), ino: String(ino) };
};

async function metadata(path: string): Promise<FileIdentity | undefined> {
	try {
		const answer = await answerOffPool(identityText(path), "identity", path, FILESYSTEM_ANSWER_DEADLINE_MS);
		if (answer === RESOLUTION_TIMED_OUT) throw new FilesystemNotAnsweringError(path, FILESYSTEM_ANSWER_DEADLINE_MS);
		return { dev: BigInt(answer.dev), ino: BigInt(answer.ino) };
	} catch (error) {
		if (isMissingPathError(error)) return undefined;
		throw error;
	}
}

/**
 * An unanswered lookup before `path` is opened refuses `path`, because it may be the identity under another name. The
 * refusal is about `path`, so it names it, and says that nothing happened yet.
 */
async function askedBeforeOpen<T>(lookup: Promise<T>, name: string, path: string): Promise<T> {
	try {
		return await lookup;
	} catch (error) {
		if (!(error instanceof MachineOpError)) throw error;
		throw new MachineOpError(
			error.code,
			`${path} was refused: the lookup of the protected ${name} was not answered in time, so whether they are the same file is unknown. Nothing was opened; the same call can be sent again.`,
			{ cause: error },
		);
	}
}

/** Metadata only. Volume semantics, not the platform name, determine case and aliases. */
export async function checkIdentityAccess(path: string, opened?: FileIdentity): Promise<void> {
	const canonical = await canonicalizeFilesystemPath(path);
	const info = opened ?? (await metadata(canonical));
	const ask = <T>(lookup: Promise<T>, name: string) => (opened ? lookup : askedBeforeOpen(lookup, name, path));
	for await (const name of protectedNames(canonical, info !== undefined)) {
		if (resolve(name) === canonical || (!info && (await ask(canonicalizeFilesystemPath(name), name)) === canonical)) {
			throw new MachineOpError("policy_denied", `IDENTITY_FILE_REFUSED ${name}`);
		}
		if (info) {
			const identity = await ask(metadata(name), name);
			if (identity && identity.dev === info.dev && identity.ino === info.ino)
				throw new MachineOpError("policy_denied", `IDENTITY_FILE_REFUSED ${name}`);
		}
	}
}

export async function readToolText(path: string): Promise<string> {
	const file = await openToolFile(path);
	try {
		return await file.readFile("utf8");
	} finally {
		await file.close();
	}
}

/**
 * Never open with O_TRUNC: the descriptor must be authorized before even a destructive write. The open is bounded by
 * the filesystem answer deadline (senpi#6736).
 */
export async function openToolFile(
	path: string,
	flags: number = constants.O_RDONLY,
	signal?: AbortSignal,
): Promise<FileHandle> {
	await checkIdentityAccess(path);
	const handle = await openAnswered(path, flags, 0o666, signal);
	try {
		await checkIdentityAccess(path, await handle.stat({ bigint: true }));
		return handle;
	} catch (error) {
		await handle.close();
		throw error;
	}
}
