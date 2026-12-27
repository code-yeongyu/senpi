import { relative, resolve, sep } from "node:path";
import type { WatchTarget } from "./watch-engine.ts";

export type ActiveTarget = {
	readonly registrationId: string;
	readonly target: WatchTarget;
	/** Presence targets rebuild the watcher set once this missing path appears. */
	readonly rearmOnCreation?: string;
};

// A discovery container only rearms its watches; the files found in it carry the change. An extensions or skills
// directory may contain only runtime state (e.g. a park's goal/no-session, or a skill's log).
const CONTAINER_TARGET_ID =
	/^builtin-(?:project-presence|global-extensions|project-extensions|project-skills|skill-\d+)$/;

export function groupChangedPaths(
	paths: readonly string[],
	targets: readonly ActiveTarget[],
	rearmedContainers: readonly string[],
): Map<string, string[]> {
	const groups = new Map<string, string[]>();
	for (const path of paths) {
		let matched = false;
		for (const activeTarget of targets) {
			if (!targetMatchesPath(activeTarget.target, path)) continue;
			matched = true;
			if (rearmedContainers.includes(resolve(path)) && CONTAINER_TARGET_ID.test(activeTarget.target.id)) continue;
			const group = groups.get(activeTarget.registrationId) ?? [];
			if (!group.includes(path)) group.push(path);
			groups.set(activeTarget.registrationId, group);
		}
		// A folder on the way to a missing one is a step, not a change: the target below it still waits for its own.
		const isStep = (target: ActiveTarget) => target.rearmOnCreation?.startsWith(`${resolve(path)}${sep}`) ?? false;
		if (!matched && !(rearmedContainers.includes(resolve(path)) && targets.some(isStep))) {
			const group = groups.get("builtin") ?? [];
			group.push(path);
			groups.set("builtin", group);
		}
	}
	return groups;
}

function targetMatchesPath(target: WatchTarget, path: string): boolean {
	const relativePath = relative(resolve(target.path), resolve(path));
	if (relativePath === ".." || relativePath.startsWith(`..${sep}`)) return false;
	switch (target.kind) {
		case "dir":
			if (relativePath.includes(sep)) return false;
			break;
		case "dir-recursive":
			break;
		default:
			return target.kind satisfies never;
	}
	if (
		target.allowList &&
		!target.allowList.some((allowed) => relativePath === allowed || relativePath.startsWith(`${allowed}${sep}`))
	) {
		return false;
	}
	if (!target.filter) return true;
	return target.filter(relativePath) || (target.directoryFilter?.(relativePath) ?? false);
}
