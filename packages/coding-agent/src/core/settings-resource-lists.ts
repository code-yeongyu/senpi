import type { Settings } from "./settings-manager.ts";

const RESOURCE_LIST_KEYS = [
	"extensions",
	"skills",
	"prompts",
	"themes",
	"hooks",
] as const satisfies readonly (keyof Settings)[];

function shapeOf(value: unknown): string {
	if (value === null) return "null";
	return Array.isArray(value) ? "array" : typeof value;
}

function invalidShape(value: unknown): string | undefined {
	if (!Array.isArray(value)) return shapeOf(value);
	const index = value.findIndex((entry) => typeof entry !== "string");
	return index === -1 ? undefined : `an array with a non-string item (${shapeOf(value[index])})`;
}

/**
 * Removes each resource list key of one parsed settings scope whose value is not an array of path strings and
 * returns one warning per removed key naming `file`; the rest of the scope is kept. Settings are parsed without a
 * schema, so an object here reached the resource resolver and crashed startup (senpi#8439).
 */
export function dropInvalidResourceLists(settings: Settings, file: string): Error[] {
	const warnings: Error[] = [];
	for (const key of RESOURCE_LIST_KEYS) {
		if (!Object.hasOwn(settings, key)) continue;
		const shape = invalidShape(settings[key]);
		if (shape === undefined) continue;
		delete settings[key];
		warnings.push(
			new Error(`"${key}" in ${file} must be an array of path strings, got ${shape}; the setting is ignored`),
		);
	}
	return warnings;
}

/**
 * Drops a non-string `shellPath` from one parsed settings scope and returns one notice naming `file`.
 * Settings are parsed without a schema, so a number, list, boolean, null or object reached
 * `normalizePath()` and crashed startup with `startsWith is not a function` (senpi#10225).
 * The file on disk is left unchanged.
 */
export function dropInvalidShellPath(settings: Settings, file: string): Error[] {
	if (!Object.prototype.hasOwnProperty.call(settings, "shellPath")) return [];
	const value: unknown = settings.shellPath;
	if (value === undefined || typeof value === "string") return [];
	delete settings.shellPath;
	return [new Error(`"shellPath" in ${file} must be a string, got ${shapeOf(value)}; the setting is ignored.`)];
}
