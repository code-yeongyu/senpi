import os from "node:os";
import type { Action, PermissionConfig, PermissionPresetName, Rule, Ruleset } from "./types.ts";
import { INTERNAL_PERMISSION_TOOLS } from "./internal-tools.ts";
import { noticeText } from "./notice-text.ts";
import { rulePermissionMatches } from "./tool-name-aliases.ts";

export const EDIT_TOOLS = ["edit", "write", "apply_patch", "multiedit"];
export const DEFAULT_PERMISSION_PRESET: PermissionPresetName = "full-access";
export const ACCEPT_EDITS_PERMISSION_PRESET_CAPABILITY = "permission_preset_accept_edits";
export const AUTO_PERMISSION_PRESET_CAPABILITY = "permission_preset_auto";

const PERMISSION_PRESET_RULES: Record<PermissionPresetName, Ruleset> = {
	"full-access": [{ permission: "*", pattern: "*", action: "allow" }],
	workspace: [
		{ permission: "*", pattern: "*", action: "ask" },
		{ permission: "read", pattern: "*", action: "allow" },
		{ permission: "list", pattern: "*", action: "allow" },
		{ permission: "grep", pattern: "*", action: "allow" },
		{ permission: "edit", pattern: "*", action: "allow" },
		{ permission: "bash", pattern: "*", action: "allow" },
		{ permission: "external_directory", pattern: "*", action: "ask" },
	],
	"accept-edits": [
		{ permission: "*", pattern: "*", action: "ask" },
		{ permission: "read", pattern: "*", action: "allow" },
		{ permission: "list", pattern: "*", action: "allow" },
		{ permission: "grep", pattern: "*", action: "allow" },
		{ permission: "edit", pattern: "*", action: "allow" },
		{ permission: "bash", pattern: "*", action: "ask" },
		{ permission: "external_directory", pattern: "*", action: "ask" },
	],
	// Ask for everything; auto-policy.ts approves, over this rule only, the calls on its allowlist.
	auto: [{ permission: "*", pattern: "*", action: "ask" }],
	"read-only": [
		{ permission: "*", pattern: "*", action: "ask" },
		{ permission: "read", pattern: "*", action: "allow" },
		{ permission: "list", pattern: "*", action: "allow" },
		{ permission: "grep", pattern: "*", action: "allow" },
		{ permission: "edit", pattern: "*", action: "ask" },
		{ permission: "bash", pattern: "*", action: "ask" },
		{ permission: "external_directory", pattern: "*", action: "ask" },
	],
	ask: [{ permission: "*", pattern: "*", action: "ask" }],
};

/**
 * The presets each preset contains: every call the listed preset runs without a prompt, the key preset runs without one
 * too (senpi#8324). This is a partial order, not a ranking: `auto` approves allowlisted read-only shell commands that
 * `accept-edits` asks for, and asks for credential-path reads that `read-only` allows.
 */
const PRESETS_WITHIN: Record<PermissionPresetName, readonly PermissionPresetName[]> = {
	"full-access": ["full-access", "workspace", "accept-edits", "auto", "read-only", "ask"],
	workspace: ["workspace", "accept-edits", "auto", "read-only", "ask"],
	"accept-edits": ["accept-edits", "read-only", "ask"],
	auto: ["auto", "ask"],
	"read-only": ["read-only", "ask"],
	ask: ["ask"],
};

/** True when `preset` runs nothing without a prompt that `bound` would prompt for. */
export function presetWithin(preset: PermissionPresetName, bound: PermissionPresetName): boolean {
	return PRESETS_WITHIN[bound].includes(preset);
}

export function expand(path: string): string {
	if (path.startsWith("~/")) {
		return os.homedir() + path.slice(1);
	}
	if (path === "~") {
		return os.homedir();
	}
	if (path.startsWith("$HOME/")) {
		return os.homedir() + path.slice(5);
	}
	if (path.startsWith("$HOME")) {
		return os.homedir() + path.slice(5);
	}
	return path;
}

const ACTIONS: readonly Action[] = ["allow", "ask", "deny"];

/** A settings entry whose action is not exactly one of allow, ask or deny. */
export interface UnknownAction {
	readonly permission: string;
	readonly pattern: string;
	readonly value: unknown;
}

/** A rule entry before action validation and tool-name handling; shared by settings files and the CLI flag. */
export interface RuleEntry {
	readonly permission: string;
	readonly pattern: string;
	readonly value: unknown;
}

/** A tool-name rule that names an action as allow; it is ignored and the notice names the permission class. */
export interface AliasAllowIgnored {
	readonly permission: string;
	readonly pattern: string;
	readonly target: string;
}

/** A rule under a name that is not a permission class, a built-in tool or a registered tool. */
export interface UnknownRuleName {
	readonly permission: string;
	readonly pattern: string;
	readonly action: Action;
}

export interface RuleConfigDiagnostics {
	readonly knownPermissionNames?: ReadonlySet<string>;
	readonly expandPatterns?: boolean;
	readonly onAliasAllowIgnored?: (entry: AliasAllowIgnored) => void;
	readonly onUnknownName?: (entry: UnknownRuleName) => void;
	/** The tool whose name stands over a path pattern although its parser never reports a path. */
	readonly onPathPatternIgnored?: (toolName: string) => void;
}

/**
 * Tool names that stand for a permission class when used as a rule's name. A full deny of a list tool
 * stays on that one tool.
 */
const TOOL_NAME_RULE_ALIASES: Readonly<
	Record<string, { readonly permission: string; readonly fullDenyStaysOnTool: boolean }>
> = {
	write: { permission: "edit", fullDenyStaysOnTool: false },
	glob: { permission: "list", fullDenyStaysOnTool: true },
	find: { permission: "list", fullDenyStaysOnTool: true },
	ls: { permission: "list", fullDenyStaysOnTool: true },
};

/** Permission classes a rule may name directly. */
const PERMISSION_CLASSES: readonly string[] = ["read", "edit", "list", "grep", "bash", "external_directory", "eval"];

const BUILTIN_KNOWN_TOOL_NAMES: readonly string[] = [
	...new Set([
		"read",
		"bash",
		"powershell",
		"edit",
		"write",
		"grep",
		"find",
		"glob",
		"ls",
		"bash_input",
		...INTERNAL_PERMISSION_TOOLS,
	]),
];

/** Whether a rule name is one the host can know without guessing. */
function ruleNameIsKnown(name: string, known?: ReadonlySet<string>): boolean {
	if (name === "*" || name.includes("*") || name.includes("?")) return true;
	if (Object.hasOwn(TOOL_NAME_RULE_ALIASES, name)) return true;
	if (PERMISSION_CLASSES.includes(name)) return true;
	if (BUILTIN_KNOWN_TOOL_NAMES.includes(name)) return true;
	if (known?.has(name) === true) return true;
	return false;
}

export function aliasAllowIgnoredNotice(entry: AliasAllowIgnored): string {
	return `Rule "${entry.permission}: allow" is ignored: "${entry.permission}" is a tool name; use ${entry.target} instead.`;
}

/** Built-in state tools whose parser never reports a path for a call written under their own name. */
const PATHLESS_TOOL_NAMES: ReadonlySet<string> = new Set(
	[...INTERNAL_PERMISSION_TOOLS].filter((name) => name !== "monitor"),
);

/** A pattern that names a path rather than a command or an argument word. */
function patternLooksLikePath(pattern: string): boolean {
	const trimmed = pattern.trim();
	if (trimmed === "" || /\s/.test(trimmed)) return false;
	return (
		trimmed === "~" ||
		trimmed.startsWith("~/") ||
		trimmed.startsWith("/") ||
		trimmed.startsWith("./") ||
		trimmed.startsWith("../") ||
		trimmed.includes("/") ||
		trimmed.includes("\\")
	);
}

/** Names the tool only: the pattern can hold a path of the person's home. */
export function pathPatternIgnoredNotice(toolName: string): string {
	return `A rule under "${toolName}" that names a path may not be in effect: ${toolName} does not report a path to compare it with.`;
}

function editDistance(left: string, right: string): number {
	const columns = right.length + 1;
	let beforePrevious: number[] | undefined;
	let previous = Array.from({ length: columns }, (_, index) => index);
	for (let i = 1; i <= left.length; i += 1) {
		const current = new Array<number>(columns).fill(i);
		for (let j = 1; j < columns; j += 1) {
			const cost = left[i - 1] === right[j - 1] ? 0 : 1;
			let value = Math.min((previous[j - 1] ?? 0) + cost, (previous[j] ?? 0) + 1, (current[j - 1] ?? 0) + 1);
			if (
				i > 1 &&
				j > 1 &&
				left[i - 1] === right[j - 2] &&
				left[i - 2] === right[j - 1] &&
				beforePrevious !== undefined
			) {
				value = Math.min(value, (beforePrevious[j - 2] ?? 0) + 1);
			}
			current[j] = value;
		}
		beforePrevious = previous;
		previous = current;
	}
	return previous[right.length] ?? 0;
}

export function suggestRuleName(name: string, known?: ReadonlySet<string>): string | undefined {
	const candidates = [
		...new Set([
			...Object.keys(TOOL_NAME_RULE_ALIASES),
			...PERMISSION_CLASSES,
			...BUILTIN_KNOWN_TOOL_NAMES,
			...(known === undefined ? [] : [...known]),
		]),
	];
	let best: string | undefined;
	let bestDistance = Number.POSITIVE_INFINITY;
	for (const candidate of candidates) {
		const limit = Math.max(name.length, candidate.length) >= 7 ? 2 : 1;
		const distance = editDistance(name.toLowerCase(), candidate.toLowerCase());
		if (distance <= limit && distance < bestDistance) {
			best = candidate;
			bestDistance = distance;
		}
	}
	return best;
}

export function unknownRuleNameNotice(entry: UnknownRuleName, known?: ReadonlySet<string>): string {
	const base = `Rule "${noticeText(entry.permission)}: ${entry.action}" may not be in effect: senpi knows no tool or permission with this name.`;
	const suggestion = suggestRuleName(entry.permission, known);
	return suggestion === undefined ? base : `${base} Did you mean "${noticeText(suggestion)}"?`;
}

/**
 * The rules of raw entries: validates actions, applies tool-name rules and notices. A deny or ask written under a tool's
 * name for its class only tightens what the entries under the class decide, wherever it stands among them.
 */
export function rulesFromEntries(
	entries: readonly RuleEntry[],
	onUnknown?: (entry: UnknownAction) => void,
	options: RuleConfigDiagnostics = {},
): Ruleset {
	const rules: Rule[] = [];
	const rulesByToolName = new Map<string, Rule[]>();
	for (const entry of entries) {
		const permission = entry.permission;
		const pattern = options.expandPatterns === false ? entry.pattern : expand(entry.pattern);
		const action = ACTIONS.find((candidate) => candidate === entry.value);
		if (action === undefined) onUnknown?.({ permission, pattern, value: entry.value });
		const resolvedAction: Action = action ?? "ask";
		const alias = Object.hasOwn(TOOL_NAME_RULE_ALIASES, permission) ? TOOL_NAME_RULE_ALIASES[permission] : undefined;
		if (alias !== undefined) {
			if (resolvedAction === "allow") {
				options.onAliasAllowIgnored?.({ permission, pattern, target: alias.permission });
				continue;
			}
			if (resolvedAction === "deny" && pattern === "*" && alias.fullDenyStaysOnTool) {
				rules.push({ permission, pattern, action: resolvedAction });
				continue;
			}
			const written = rulesByToolName.get(permission) ?? [];
			written.push({ permission: alias.permission, pattern, action: resolvedAction, writtenPermission: permission });
			rulesByToolName.set(permission, written);
			continue;
		}
		if (PATHLESS_TOOL_NAMES.has(permission) && patternLooksLikePath(pattern)) {
			options.onPathPatternIgnored?.(permission);
		}
		const known = options.knownPermissionNames;
		if (!ruleNameIsKnown(permission, known) && suggestRuleName(permission, known) !== undefined) {
			options.onUnknownName?.({ permission, pattern, action: resolvedAction });
		}
		rules.push({ permission, pattern, action: resolvedAction });
	}
	return [...rules, ...[...rulesByToolName.values()].flatMap(narrowOnly)];
}

/**
 * The rules of a settings `permission` map. Settings JSON is not checked against `PermissionConfig`, so an action that is
 * not exactly `allow`, `ask` or `deny` (`"Allow"`, `true`, `"allow "`) fails closed: it becomes `ask`, never an allow
 * and never a value the decisions would read as one, and `onUnknown` hears of it (senpi#8338).
 */
export function fromConfig(
	config: PermissionConfig,
	onUnknown?: (entry: UnknownAction) => void,
	options: RuleConfigDiagnostics = {},
): Ruleset {
	const entries: RuleEntry[] = [];
	for (const [permission, value] of Object.entries(config) as [string, unknown][]) {
		// A `null` map is malformed, not an action: it throws, as it always did, so the permission setup fails closed.
		if (value === null) throw new Error(`Invalid permission rules for "${noticeText(permission)}": null`);
		if (typeof value !== "object") {
			entries.push({ permission, pattern: "*", value });
		} else {
			for (const [pattern, action] of Object.entries(value)) entries.push({ permission, pattern, value: action });
		}
	}
	return rulesFromEntries(entries, onUnknown, options);
}

const presetRules = new WeakSet<Rule>();

export function rulesForPreset(preset: PermissionPresetName): Ruleset {
	return PERMISSION_PRESET_RULES[preset].map((rule) => {
		const copy = { ...rule };
		presetRules.add(copy);
		return copy;
	});
}

/** True only for a rule object produced by `rulesForPreset`, never for a user's identical rule. */
export function isPresetRule(rule: Rule): boolean {
	return presetRules.has(rule);
}

const narrowOnlyGroups = new WeakMap<Rule, object>();

/**
 * Copies of `rules`, marked as one group that can only narrow what the rules before it decide: an untrusted project's own
 * rules (senpi#8333), and the rules written under one tool's name. A rule that is already in a group stays in it.
 */
export function narrowOnly(rules: Ruleset): Ruleset {
	const group = {};
	return rules.map((rule) => {
		const copy = { ...rule };
		narrowOnlyGroups.set(copy, narrowOnlyGroups.get(rule) ?? group);
		return copy;
	});
}

/** deny > ask > allow. */
export const RESTRICTIVENESS: Readonly<Record<Rule["action"], number>> = { allow: 0, ask: 1, deny: 2 };

/**
 * Last match wins over `ruleset`, except that a narrow-only group takes effect only where it is stricter than what the
 * rules before it decide (or where none of them matched); rules after it still override it.
 */
export function lastMatchNarrowed<R extends Rule | undefined>(ruleset: Ruleset, decide: (rules: Ruleset) => R): R {
	if (!ruleset.some((rule) => narrowOnlyGroups.has(rule))) return decide(ruleset);
	let decided = decide([]);
	let matched = false;
	for (let start = 0, end = 0; start < ruleset.length; start = end) {
		const group = groupOf(ruleset[start]);
		while (end < ruleset.length && groupOf(ruleset[end]) === group) end++;
		const run = ruleset.slice(start, end);
		const found = decide(run);
		if (found === undefined || !run.includes(found)) continue;
		const stricter = decided === undefined || RESTRICTIVENESS[found.action] > RESTRICTIVENESS[decided.action];
		if (group !== undefined && matched && !stricter) continue;
		decided = found;
		matched = true;
	}
	return decided;
}

const groupOf = (rule: Rule | undefined): object | undefined => rule && narrowOnlyGroups.get(rule);

export function merge(...rulesets: Ruleset[]): Ruleset {
	return rulesets.flat();
}

export function disabled(tools: string[], ruleset: Ruleset): Set<string> {
	const result = new Set<string>();

	for (const tool of tools) {
		const permission = EDIT_TOOLS.includes(tool) ? "edit" : tool;

		const rule = lastMatchNarrowed(ruleset, (rules) =>
			rules.findLast((rule) => rulePermissionMatches(permission, rule.permission)),
		);

		if (rule && rule.pattern === "*" && rule.action === "deny") {
			result.add(tool);
		}
	}

	return result;
}
