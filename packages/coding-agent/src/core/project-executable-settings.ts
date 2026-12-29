import { join } from "node:path";
import { resolvePath } from "../utils/paths.ts";
import { knownMainCheckoutKey } from "./linked-worktree-checkout.ts";
import { type ProjectTrustNearestEntry, ProjectTrustStore } from "./trust-manager.ts";

/**
 * Settings that name an executable or a command line, enable a provider that runs one a project can choose (senpi#6362),
 * choose where the person's session transcripts are written, or choose which built-in extensions load. They count only when
 * the person decided to trust the project; from any other project they are reported as ignored.
 */
export const EXECUTABLE_SETTING_PATHS = [
	"shellPath",
	"sessionDir",
	"shellCommandPrefix",
	"npmCommand",
	"externalEditor",
	"cursorCliOauthProvider.enabled",
	"cursorCliOauthProvider.executablePath",
	"enabledBuiltinExtensions",
	"disabledBuiltinExtensions",
] as const;

/** Where the saved trust decisions live; a settings cache keyed on it notices a decision made after it was built. */
export function projectTrustFilePath(agentDir: string): string {
	return join(resolvePath(agentDir), "trust.json");
}

/**
 * The saved entry that decides for `cwd` (`null`: nothing is saved): its nearest one, else, in a linked worktree, the one
 * of the main checkout last learned for it. `undefined` when the store cannot be read.
 */
export function readSavedProjectTrust(cwd: string, agentDir: string): ProjectTrustNearestEntry | null | undefined {
	try {
		return new ProjectTrustStore(agentDir).getNearestEntry(cwd, knownMainCheckoutKey);
	} catch {
		return undefined;
	}
}

/** Whether the person's saved decision for `cwd` is trust; anything else is not. */
export function savedProjectTrusted(cwd: string, agentDir: string): boolean {
	return readSavedProjectTrust(cwd, agentDir)?.decision === true;
}

function hasPath(value: unknown, path: string): boolean {
	let current: unknown = value;
	for (const key of path.split(".")) {
		if (typeof current !== "object" || current === null || !Object.hasOwn(current, key)) return false;
		current = Reflect.get(current, key);
	}
	return true;
}

/** The executable-naming keys a project's (already loaded) settings set. */
export function executableSettingPathsIn(settings: object): string[] {
	return EXECUTABLE_SETTING_PATHS.filter((key) => hasPath(settings, key));
}

/** A copy of `settings` without the given dotted paths; an emptied parent object is removed too. */
export function withoutSettingPaths<T extends object>(settings: T, paths: readonly string[]): T {
	const copy = structuredClone(settings) as Record<string, unknown>;
	for (const path of paths) {
		const keys = path.split(".");
		const last = keys.pop();
		if (last === undefined) continue;
		const parent = keys.reduce<unknown>(
			(node, key) => (typeof node === "object" && node !== null ? Reflect.get(node, key) : undefined),
			copy,
		);
		if (typeof parent !== "object" || parent === null) continue;
		Reflect.deleteProperty(parent, last);
		if (keys.length > 0 && Object.keys(parent).length === 0) {
			const grand = keys
				.slice(0, -1)
				.reduce<unknown>(
					(node, key) => (typeof node === "object" && node !== null ? Reflect.get(node, key) : undefined),
					copy,
				);
			if (typeof grand === "object" && grand !== null) Reflect.deleteProperty(grand, keys[keys.length - 1] ?? "");
		}
	}
	return copy as T;
}
