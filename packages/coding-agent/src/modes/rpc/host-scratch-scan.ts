import { readdir } from "node:fs/promises";
import { INTERNAL_HOST_DIR_PREFIX } from "./host-lifecycle-scratch.ts";
import { ALIAS_PREFIX } from "./host-socket-bind.ts";

interface ScratchNames {
	readonly internal: readonly string[];
	readonly aliases: readonly string[];
}

const scanning = new Map<string, Promise<ScratchNames>>();

// Both reapers visit the same temporary roots before the endpoint lock. Share only
// the directory read in progress. Each reaper still verifies the entries itself.
export function hostScratchNames(root: string): Promise<ScratchNames> {
	const existing = scanning.get(root);
	if (existing) return existing;
	const scan = readdir(root)
		.then((names) => {
			const internal: string[] = [];
			const aliases: string[] = [];
			for (const name of names) {
				if (name.startsWith(INTERNAL_HOST_DIR_PREFIX)) internal.push(name);
				else if (name.startsWith(ALIAS_PREFIX)) aliases.push(name);
			}
			return { internal, aliases };
		})
		.finally(() => scanning.delete(root));
	scanning.set(root, scan);
	return scan;
}
