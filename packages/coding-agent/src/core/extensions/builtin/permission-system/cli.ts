import { type RuleConfigDiagnostics, rulesFromEntries, type UnknownAction } from "./config.ts";
import type { PermissionPresetName, Ruleset } from "./types.ts";

export interface PermissionFlagOptions extends RuleConfigDiagnostics {
	readonly onUnknownAction?: (entry: UnknownAction) => void;
}

export function parsePermissionFlag(value: string, options: PermissionFlagOptions = {}): Ruleset {
	const { onUnknownAction, ...diagnostics } = options;
	const entries: { readonly permission: string; readonly pattern: string; readonly value: unknown }[] = [];
	for (const entry of value.split(",")) {
		const trimmed = entry.trim();
		if (!trimmed) continue;
		const match = trimmed.match(/^([^:=]+)(?::([^=]+))?=(.+)$/);
		if (!match) continue;
		const [, permission, pattern, action] = match;
		entries.push({
			permission: (permission ?? "").trim(),
			pattern: pattern ? pattern.trim() : "*",
			value: (action ?? "").trim(),
		});
	}
	return rulesFromEntries(entries, onUnknownAction, { ...diagnostics, expandPatterns: false });
}

export function parsePermissionPresetFlag(value: string): PermissionPresetName | undefined {
	return parsePermissionPresetName(value.trim());
}

export const PERMISSION_PRESET_NAMES: readonly PermissionPresetName[] = [
	"full-access",
	"workspace",
	"accept-edits",
	"auto",
	"read-only",
	"ask",
];

export function parsePermissionPresetName(value: string): PermissionPresetName | undefined {
	return PERMISSION_PRESET_NAMES.find((name) => name === value);
}
