import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { MachineOpError } from "../errors.ts";
import { canonicalizeFilesystemPath } from "../policy/filesystem.ts";
import { identityDirectories, identityFilesForNativeSearch } from "./identity-access.ts";

const inside = (parent: string, path: string): boolean => {
	const rest = relative(parent, path);
	return rest === "" || (!isAbsolute(rest) && rest !== ".." && !rest.startsWith(`..${sep}`));
};

/** A bind mount has a different realpath but the same backing filesystem and
 * subtree. Translate the protected roots into visible mount coordinates before
 * launching helpers which only accept path globs. */
export function mountedIdentityAliases(roots: readonly string[], mountinfo: string): string[] {
	const decode = (s: string) => s.replace(/\\([0-7]{3})/g, (_, n: string) => String.fromCharCode(parseInt(n, 8)));
	const mounts = mountinfo
		.split("\n")
		.flatMap((line) => {
			const [, , device, subtree, mount] = line.split(" ", 5);
			return device && subtree && mount ? [{ device, subtree: decode(subtree), mount: decode(mount) }] : [];
		})
		.sort((a, b) => b.mount.length - a.mount.length);
	const aliases = new Set<string>();
	for (const root of roots) {
		const source = mounts.find((m) => inside(m.mount, root));
		if (!source) continue;
		const backing = resolve(source.subtree, relative(source.mount, root));
		for (const m of mounts) {
			if (m.device !== source.device || m === source) continue;
			if (inside(m.subtree, backing)) aliases.add(resolve(m.mount, relative(m.subtree, backing)));
			else if (inside(backing, m.subtree)) aliases.add(m.mount);
		}
	}
	return [...aliases];
}

export async function identityWalk(root: string) {
	return identityWalkWithMounts(
		root,
		process.platform === "linux" ? await readFile("/proc/self/mountinfo", "utf8") : "",
	);
}

/** `mountinfo` is the Linux mount table; dedicated directories and identity files are both expanded into every
 * bind-mount alias, the shared `$HOME/.omo` parent never is. */
export async function identityWalkWithMounts(root: string, mountinfo: string) {
	const expand = async (paths: string[]) => {
		const canonical = await Promise.all(paths.map(canonicalizeFilesystemPath));
		return [
			...new Set([
				...paths.map((path) => resolve(path)),
				...canonical,
				...mountedIdentityAliases(canonical, mountinfo),
			]),
		];
	};
	const sharedRoot = resolve(process.env.HOME || homedir(), ".omo");
	const sharedCanonicalRoot = await canonicalizeFilesystemPath(sharedRoot);
	const directoryPairs = await Promise.all(
		identityDirectories().map(async (path) => ({
			original: path,
			canonical: await canonicalizeFilesystemPath(path),
		})),
	);
	const dedicatedDirs = directoryPairs.filter(
		({ original, canonical }) => resolve(original) !== sharedRoot && resolve(canonical) !== sharedCanonicalRoot,
	);
	const privateDirs = await expand(dedicatedDirs.flatMap(({ original, canonical }) => [original, canonical]));
	const start = await canonicalizeFilesystemPath(root);
	const denied = privateDirs.find((p) => inside(p, start));
	if (denied) throw new MachineOpError("policy_denied", `IDENTITY_FILE_REFUSED ${denied}`);
	const files = await expand(await identityFilesForNativeSearch());
	const protectedFiles = new Set(files);
	if (protectedFiles.has(start)) throw new MachineOpError("policy_denied", `IDENTITY_FILE_REFUSED ${start}`);
	const hidden = (path: string) => privateDirs.some((p) => inside(p, path)) || protectedFiles.has(resolve(path));
	const globs = [
		...privateDirs
			.filter((p) => inside(start, p))
			.map(
				(p) =>
					"/" +
					relative(start, p)
						.split(sep)
						.join("/")
						.replace(/[\\*?[\]{}!]/g, "\\$&"),
			),
		...[...protectedFiles]
			.filter((p) => inside(start, p))
			.map(
				(p) =>
					"/" +
					relative(start, p)
						.split(sep)
						.join("/")
						.replace(/[\\*?[\]{}!]/g, "\\$&"),
			),
	];
	return { start, dirs: privateDirs, files, hidden, globs };
}
