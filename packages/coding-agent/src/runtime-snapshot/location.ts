import { accessSync, constants, lstatSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, sep } from "node:path";

/** Stay outside the entire node_modules tree, including nested or scoped installs replaced on upgrade. */
export function installVolumeRegistry(install: string): string | undefined {
	const uid = process.getuid?.();
	if (uid === undefined) return undefined;
	const modules = install.indexOf(`${sep}node_modules${sep}`);
	const prefix = modules < 0 ? dirname(install) : install.slice(0, modules);
	if (!prefix || prefix === dirname(prefix)) return undefined;
	const parent = statSync(prefix);
	if (parent.uid !== uid || (parent.mode & 0o022) !== 0 || parent.dev !== statSync(install).dev) return undefined;
	const cache = join(prefix, `.senpi-runtime-${uid}`);
	const root = join(cache, "snapshots");
	for (const path of [cache, root]) {
		if (mkdirSync(path, { recursive: true, mode: 0o700 }) && path === cache) {
			writeFileSync(join(cache, ".gitignore"), "*\n", { flag: "wx" });
		}
		const entry = lstatSync(path);
		if (!entry.isDirectory() || entry.uid !== uid || (entry.mode & 0o077) !== 0 || entry.dev !== parent.dev) {
			return undefined;
		}
	}
	accessSync(root, constants.W_OK | constants.X_OK);
	return root;
}

export function runtimeRegistry(install: string, agentDir: string): string {
	const local = join(agentDir, "runtime");
	mkdirSync(local, { recursive: true });
	if (statSync(local).dev === statSync(install).dev) return local;
	try {
		return installVolumeRegistry(install) ?? local;
	} catch {
		// Read-only prefixes still get a complete snapshot via the ordinary cross-volume copy.
		return local;
	}
}
