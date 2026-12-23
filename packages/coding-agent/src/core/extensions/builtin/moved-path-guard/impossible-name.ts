import { basename, dirname, join } from "node:path";
import { isAbsent } from "./breadcrumb-trust.ts";
import type { Lookup } from "./lookups.ts";

export const isTooLong = (error: unknown): boolean => (error as { code?: unknown } | null)?.code === "ENAMETOOLONG";

const tooLong = (path: string, ask: Lookup): Promise<boolean> => ask("lstat", path).then(() => false, isTooLong);

/** A path as long as `folder/name` that stays in `folder`, to tell a long name from a long path. */
const equallyLong = (folder: string, name: string): string => {
	const bytes = Buffer.byteLength(name);
	return `${folder}/${"./".repeat(bytes / 2)}${bytes % 2 === 0 ? "" : "."}`;
};

/** The highest folder above `folder` on the same file system, or `undefined` when `folder` does not exist. */
async function topOfFileSystem(folder: string, ask: Lookup): Promise<string | undefined> {
	const facts = await ask("stat", folder).catch((error: unknown) => {
		if (isAbsent(error)) return undefined;
		throw error;
	});
	if (facts === undefined) return undefined;
	let top = folder;
	while (dirname(top) !== top && (await ask("stat", dirname(top))).dev === facts.dev) top = dirname(top);
	return top;
}

/** Whether the file system at `parent` holds no name like `name`, rather than the whole path being too long. */
async function isImpossibleName(parent: string, name: string, ask: Lookup): Promise<boolean> {
	// A path that is too long proves nothing about the name in it, but the start of a name is no longer than the name, so
	// a start that is too long proves it. The longest start whose path still fits decides. It is tried in the top folder,
	// where the path leaves the most room: on macOS a name is too long from 256 UTF-16 units, which can be 768 bytes of
	// the 1023 a path may have (senpi#9517).
	const top = await topOfFileSystem(parent, ask);
	if (top === undefined) return false;
	let low = 0;
	let high = name.length;
	while (low < high) {
		const middle = Math.ceil((low + high) / 2);
		if (await tooLong(equallyLong(top, name.slice(0, middle)), ask)) high = middle - 1;
		else low = middle;
	}
	return tooLong(join(top, name.slice(0, low)), ask);
}

/**
 * The location of a path one of whose names no file system there can hold, such as base64 text with a slash in it
 * (senpi#9424): the resolved folder before that name, plus the name. Nothing can exist at or below it, but the folder
 * still decides whether it moved. `undefined` when the path is too long for another reason. The file system itself is
 * asked, since each counts a name's length differently (bytes, characters or UTF-16 units).
 */
export async function locationOfImpossibleName(path: string, ask: Lookup): Promise<string | undefined> {
	const parts: string[] = [];
	for (let part = path; dirname(part) !== part; part = dirname(part)) parts.unshift(part);
	// Once a path is too long, everything below it is, so the first one that is can be searched for by halves.
	let low = 0;
	let high = parts.length - 1;
	while (low < high) {
		const middle = Math.floor((low + high) / 2);
		if (await tooLong(parts[middle] as string, ask)) high = middle;
		else low = middle + 1;
	}
	const first = parts[low];
	if (first === undefined || !(await tooLong(first, ask))) return undefined;
	const parent = await ask("canonical", dirname(first));
	const name = basename(first);
	return (await isImpossibleName(parent, name, ask)) ? join(parent, name) : undefined;
}
