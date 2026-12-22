import { lstat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { canonicalizeFilesystemPath } from "../../../tools/filesystem-policy.ts";

export const isTooLong = (error: unknown): boolean => (error as { code?: unknown } | null)?.code === "ENAMETOOLONG";

const tooLong = (path: string): Promise<boolean> => lstat(path).then(() => false, isTooLong);

/** A path as long as `parent/name` that stays in `parent`, to tell a long name from a long path. */
const equallyLong = (parent: string, name: string): string =>
	`${parent}/${"./".repeat(Math.ceil(Buffer.byteLength(name) / 2))}`;

/** Whether the file system at `parent` holds no name like `name`, rather than the whole path being too long. */
async function isImpossibleName(parent: string, name: string): Promise<boolean> {
	// The start of a name is no longer than the name, so a start that is too long proves it. Shorter starts are tried
	// because a very long name also makes the path too long, which proves nothing about the name.
	for (let length = name.length; length > 0; length = Math.floor(length / 2)) {
		const start = name.slice(0, length);
		if (!(await tooLong(join(parent, start)))) return false;
		if (!(await tooLong(equallyLong(parent, start)))) return true;
	}
	return false;
}

/**
 * The location of a path one of whose names no file system there can hold, such as base64 text with a slash in it
 * (senpi#9424): the resolved folder before that name, plus the name. Nothing can exist at or below it, but the folder
 * still decides whether it moved. `undefined` when the path is too long for another reason. The file system itself is
 * asked, since each counts a name's length differently (bytes, characters or UTF-16 units).
 */
export async function locationOfImpossibleName(path: string): Promise<string | undefined> {
	const parts: string[] = [];
	for (let part = path; dirname(part) !== part; part = dirname(part)) parts.unshift(part);
	// Once a path is too long, everything below it is, so the first one that is can be searched for by halves.
	let low = 0;
	let high = parts.length - 1;
	while (low < high) {
		const middle = Math.floor((low + high) / 2);
		if (await tooLong(parts[middle] as string)) high = middle;
		else low = middle + 1;
	}
	const first = parts[low];
	if (first === undefined || !(await tooLong(first))) return undefined;
	const parent = await canonicalizeFilesystemPath(dirname(first));
	const name = basename(first);
	return (await isImpossibleName(parent, name)) ? join(parent, name) : undefined;
}
