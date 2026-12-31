// What the deprecated preset-append mode adds to Claude Code's own preset: the nearest AGENTS.md and the project rules
// block. The skill catalog (with paths shown as Claude Code's) is extracted in skill-locations.ts.
import { dirname, join, resolve } from "node:path";
import { CONFIG_DIR_NAME, getAgentDir } from "../../../../config.ts";
import { contextFileOwner } from "../../../context-files.ts";
import { type InstructionScope, instructionWalkStep } from "../../../instruction-scope.ts";
import { readOwnedTextFile } from "../../../owned-text-file.ts";
import {
	PROJECT_RULES_END_MARKER,
	PROJECT_RULES_HEADING,
	PROJECT_RULES_REGION_END_MARKER,
	PROJECT_RULES_REGION_START_MARKER,
	PROJECT_RULES_START_MARKER,
} from "../rules/rules/constants.ts";

/** The nearest AGENTS.md from cwd up, honouring the instruction scope: never the home directory's under agentDirOnly, nothing above stopAt (omo#15455). */
function readAgentsMdInParents(cwd: string, scope: InstructionScope): string | undefined {
	const step = instructionWalkStep(scope);
	let current = resolve(cwd);
	while (true) {
		const at = step(current);
		if (at === "stop") return undefined;
		const file = readOwnedTextFile(join(current, "AGENTS.md"), contextFileOwner(current, scope));
		if (file.kind === "text") return file.text;
		const parent = dirname(current);
		if (at === "last" || parent === current) return undefined;
		current = parent;
	}
}

function sanitizeAgentsContent(content: string): string {
	const configDirectory = CONFIG_DIR_NAME.replace(/^\./, "");
	const escapedConfigDirectory = configDirectory.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	return content
		.replace(new RegExp(`~/${escapedConfigDirectory}\\b`, "gi"), "~/.claude")
		.replace(new RegExp(`(^|[\\s'"\`])\\.${escapedConfigDirectory}/`, "g"), "$1.claude/")
		.replace(new RegExp(`\\b${escapedConfigDirectory}\\b`, "gi"), "environment");
}

export function extractAgentsAppend(cwd: string, scope: InstructionScope): string | undefined {
	let text = readAgentsMdInParents(cwd, scope);
	if (text === undefined) {
		const own = readOwnedTextFile(join(getAgentDir(), "AGENTS.md"), undefined);
		if (own.kind !== "text") return undefined;
		text = own.text;
	}
	const content = sanitizeAgentsContent(text.trim());
	return content.length > 0 ? `# CLAUDE.md\n\n${content}` : undefined;
}

/**
 * This lane rebuilds the prompt from the `claude_code` preset plus `append`, so any
 * region of senpi's composed prompt without an extractor here never reaches the model.
 *
 * Located by the rules builtin's opaque region sentinels rather than the model-facing
 * `<project_rules>` tags, which surrounding prompt content may legitimately contain.
 * The sentinels are a reserved wire literal but nothing neutralizes them outside the block, so
 * each candidate is structurally validated and rejected candidates are skipped - otherwise a
 * context file carrying one would shadow the real block or cross-match its end sentinel.
 * Fail-closed on a missing end sentinel: never read to end-of-string, or the sections
 * extensions append after this one get relabelled as project rules.
 */
export function extractProjectRulesAppend(systemPrompt: string | undefined): string | undefined {
	if (!systemPrompt) return undefined;
	let searchFrom = 0;
	while (searchFrom <= systemPrompt.length) {
		const sentinelStart = systemPrompt.indexOf(PROJECT_RULES_REGION_START_MARKER, searchFrom);
		if (sentinelStart === -1) return undefined;
		const regionStart = sentinelStart + PROJECT_RULES_REGION_START_MARKER.length;
		const regionEnd = systemPrompt.indexOf(PROJECT_RULES_REGION_END_MARKER, regionStart);
		if (regionEnd === -1) return undefined;
		const region = systemPrompt.slice(regionStart, regionEnd).trim();
		if (isProjectRulesEnvelope(region)) return region;
		searchFrom = regionStart;
	}
	return undefined;
}

function isProjectRulesEnvelope(region: string): boolean {
	return (
		region.startsWith(`${PROJECT_RULES_START_MARKER}\n${PROJECT_RULES_HEADING}\n`) &&
		region.endsWith(`\n${PROJECT_RULES_END_MARKER}`)
	);
}
