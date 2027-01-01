import type { SettingsManager } from "../../../settings-manager.ts";
import { fromConfig } from "./config.ts";
import type { IdentityMatcher } from "./evaluate.ts";
import type { PermissionConfig, Ruleset } from "./types.ts";
import { rulePermissionMatches } from "./tool-name-aliases.ts";
import { Wildcard } from "./wildcard.ts";

/** Last matching deny in global, project, CLI order, as used by the tool refusal. */
export function findDenyProvenance(
	settingsManager: SettingsManager,
	cliRuleset: Ruleset,
	permission: string,
	patterns: readonly string[],
	matchesIdentity?: IdentityMatcher,
):
	| {
			layer: "global" | "project" | "cli";
			permission: string;
			writtenPermission?: string;
			pattern: string;
			action: string;
			otherLayerDenies: boolean;
	  }
	| undefined {
	const matches = (rules: Ruleset) =>
		rules.filter(
			(rule) =>
				rule.action === "deny" &&
				rulePermissionMatches(permission, rule.permission) &&
				(patterns.some(
					(value) =>
						Wildcard.match(value, rule.pattern) ||
						(rule.pattern.endsWith(" *") && Wildcard.match(value, rule.pattern.slice(0, -2))),
				) ||
					(matchesIdentity?.(rule.pattern) ?? false)),
		);
	const globalPermission = (settingsManager.getGlobalSettings() as { permission?: PermissionConfig }).permission;
	const globalMatches = matches(globalPermission ? fromConfig(globalPermission) : []);
	const projectPermission = (settingsManager.getProjectSettings() as { permission?: PermissionConfig }).permission;
	const projectMatches = matches(projectPermission ? fromConfig(projectPermission) : []);
	const cliMatches = matches(cliRuleset);
	const resolved = (
		layer: "cli" | "project" | "global",
		match: Ruleset[number] | undefined,
		otherLayerDenies: boolean,
	) => {
		if (match === undefined) return undefined;
		return { layer, ...match, permission: match.writtenPermission ?? match.permission, otherLayerDenies };
	};
	if (cliMatches.length > 0) {
		return resolved("cli", cliMatches[cliMatches.length - 1], projectMatches.length > 0 || globalMatches.length > 0);
	}
	if (projectMatches.length > 0) {
		return resolved("project", projectMatches[projectMatches.length - 1], globalMatches.length > 0);
	}
	if (globalMatches.length > 0) {
		return resolved("global", globalMatches[globalMatches.length - 1], false);
	}
	return undefined;
}
