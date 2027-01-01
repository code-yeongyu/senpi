import { posix, sep, win32 } from "node:path";
import type { ResourceDiagnostic } from "./diagnostics.ts";
import { pinnedDisplayPath } from "./dynamic-prompt/workstation.ts";
import type { Skill } from "./skills.ts";

const COMPACT_SKILL_CATALOG_COUNT = 100;
const COMPACT_SKILL_CATALOG_DESCRIPTION_BYTES = 16 * 1024;
const MAX_SKILL_CATALOG_BYTES = 48 * 1024;
const ONE_LINE_DESCRIPTION_MAX_CHARS = 160;
// A catalog whose 160-character lines overflow the section cap tries shorter lines before dropping descriptions.
const TIGHT_ONE_LINE_DESCRIPTION_MAX_CHARS = 100;
const MIN_FILL_CHARS = 24;
// The when-to-use clause ("Use when...", "MUST USE for...", "Triggers: ...") is what the model selects a skill on.
// An explicit trigger phrase anywhere in the description wins over the generic verb form, which also matches ordinary
// imperative prose ("Run the formatter for each package before tagging."); the verb form is only the fallback.
const CLAUSE_START = /(?:^|(?<=[.!?;:)]\s)|(?<=\s[-\u2013\u2014]\s))/.source;
const EXPLICIT_TRIGGER_CLAUSE = new RegExp(
	String.raw`${CLAUSE_START}(?:MUST (?:USE|READ|use|read)\b|USE ONLY WHEN\b|Use (?:when|whenever|for)\b|(?:Korean )?[Tt]riggers?(?::| -| on\b)|This skill should be used\b|Use this\b|When the user\b)`,
);
const VERB_TRIGGER_CLAUSE = new RegExp(
	String.raw`${CLAUSE_START}(?:Use|Used|Read|Load|Invoke|Apply|Run|Call)\b[^.!?]{0,40}?\b(?:when|whenever|for|before|after|if|only)\b`,
);
const SENTENCE_END = /[.!?](?=\s|$)/g;

export interface SkillCatalogLimits {
	compactSkillCount?: number;
	compactDescriptionBytes?: number;
	maxBytes?: number;
}

function positiveLimit(value: number | undefined, fallback: number): number {
	return typeof value === "number" && Number.isFinite(value) && value >= 1 ? Math.floor(value) : fallback;
}

function resolveSkillCatalogLimits(limits?: SkillCatalogLimits): Required<SkillCatalogLimits> {
	return {
		compactSkillCount: positiveLimit(limits?.compactSkillCount, COMPACT_SKILL_CATALOG_COUNT),
		compactDescriptionBytes: positiveLimit(limits?.compactDescriptionBytes, COMPACT_SKILL_CATALOG_DESCRIPTION_BYTES),
		maxBytes: positiveLimit(limits?.maxBytes, MAX_SKILL_CATALOG_BYTES),
	};
}

function displayBytes(bytes: number): string {
	return bytes % 1024 === 0 ? `${bytes / 1024} KiB` : `${bytes} bytes`;
}

/** A catalog this large is listed by name plus a one-line description, since it rides on every request. */
export function isLargeSkillCatalog(skills: readonly Skill[], limits?: SkillCatalogLimits): boolean {
	return exceedsCompactThreshold(skills, resolveSkillCatalogLimits(limits));
}

function exceedsCompactThreshold(skills: readonly Skill[], limits: Required<SkillCatalogLimits>): boolean {
	if (skills.length > limits.compactSkillCount) return true;
	let bytes = 0;
	for (const skill of skills) {
		bytes += Buffer.byteLength(skill.description, "utf8");
		if (bytes > limits.compactDescriptionBytes) return true;
	}
	return false;
}

export function warnIfLargeSkillCatalog(skills: readonly Skill[], limits?: SkillCatalogLimits): ResourceDiagnostic[] {
	const resolved = resolveSkillCatalogLimits(limits);
	const catalog = buildSkillCatalog(skills, "read", resolved);
	if (!catalog.compact && !catalog.namesOnly) return [];
	return [
		{
			type: "warning",
			category: "size-limit",
			message: catalog.namesOnly
				? `The skills section is limited to ${displayBytes(resolved.maxBytes)}: descriptions were dropped and ${catalog.omitted} skills were omitted. Remove unused skills to shrink every request.`
				: `The skills catalog uses one-line descriptions to limit request size (above ${resolved.compactSkillCount} skills, ${displayBytes(resolved.compactDescriptionBytes)} of descriptions, or ${displayBytes(resolved.maxBytes)} rendered). Remove unused skills to shrink every request.`,
		},
	];
}

function buildSkillCatalog(
	skills: readonly Skill[],
	fileReadTool: "read" | "bash",
	limits: Required<SkillCatalogLimits>,
) {
	const visible = skills.filter((skill) => !skill.disableModelInvocation);
	const compact = exceedsCompactThreshold(visible, limits);
	const { maxBytes } = limits;
	const options = {
		fileReadTool,
		compact,
		namesOnly: false,
		omitted: 0,
		descriptionChars: ONE_LINE_DESCRIPTION_MAX_CHARS,
	};
	const prompt = renderSkills(visible, options);
	if (Buffer.byteLength(prompt) <= maxBytes) return { prompt, compact, namesOnly: false, omitted: 0 };
	if (!compact) {
		const compactPrompt = renderSkills(visible, { ...options, compact: true });
		if (Buffer.byteLength(compactPrompt) <= maxBytes) {
			return { prompt: compactPrompt, compact: true, namesOnly: false, omitted: 0 };
		}
	}
	const tightPrompt = renderSkills(visible, {
		...options,
		compact: true,
		descriptionChars: TIGHT_ONE_LINE_DESCRIPTION_MAX_CHARS,
	});
	if (Buffer.byteLength(tightPrompt) <= maxBytes) {
		return { prompt: tightPrompt, compact: true, namesOnly: false, omitted: 0 };
	}
	const minimal = { ...options, namesOnly: true };
	const namesPrompt = renderSkills(visible, minimal);
	if (Buffer.byteLength(namesPrompt) <= maxBytes) {
		return { prompt: namesPrompt, compact, namesOnly: true, omitted: 0 };
	}
	// Include the zero-skill omission notice in the search. Even that wrapper may not fit.
	let low = 0;
	let high = visible.length - 1;
	let fitted = "";
	while (low <= high) {
		const count = Math.floor((low + high) / 2);
		const candidate = renderSkills(visible.slice(0, count), { ...minimal, omitted: visible.length - count });
		if (Buffer.byteLength(candidate) <= maxBytes) {
			fitted = candidate;
			low = count + 1;
		} else high = count - 1;
	}
	return { prompt: fitted, compact, namesOnly: true, omitted: visible.length - Math.max(0, high) };
}

// A cut keeps the whole when-to-use sentence (or its start, when that sentence alone is too long) and spends the
// remaining room on the leading what-it-does text, then on whatever follows the trigger sentence.
function oneLineDescription(description: string, maxChars: number): string {
	const text = description.trim().replace(/\s+/g, " ");
	if (text.length <= maxChars) return text;
	const trigger = EXPLICIT_TRIGGER_CLAUSE.exec(text) ?? VERB_TRIGGER_CLAUSE.exec(text);
	if (!trigger) return truncate(text, maxChars);
	SENTENCE_END.lastIndex = trigger.index;
	const end = SENTENCE_END.exec(text)?.index;
	const clauseEnd = end === undefined ? text.length : end + 1;
	const clause = text.slice(trigger.index, clauseEnd);
	if (clause.length >= maxChars) return truncate(clause, maxChars);
	let room = maxChars - clause.length;
	const fill = (part: string): string => {
		if (part.length === 0 || room - 1 < MIN_FILL_CHARS) return "";
		const kept = truncate(part, room - 1);
		room -= kept.length + 1;
		return kept;
	};
	const lead = fill(text.slice(0, trigger.index).trim());
	const rest = fill(text.slice(clauseEnd).trim());
	return [lead, clause, rest].filter((part) => part.length > 0).join(" ");
}

function truncate(text: string, maxChars: number): string {
	if (text.length <= maxChars) return text;
	const head = text.slice(0, maxChars - 1);
	const wordEnd = head.lastIndexOf(" ");
	return `${(wordEnd > maxChars / 2 ? head.slice(0, wordEnd) : head).replace(/[\s,;:]+$/, "")}…`;
}

/**
 * Format skills for inclusion in a system prompt.
 * Uses XML format per Agent Skills standard.
 * See: https://agentskills.io/integrate-skills
 *
 * Skills with disableModelInvocation=true are excluded from the prompt
 * (they can only be invoked explicitly via /skill:name commands).
 */
// Skill roots share long absolute prefixes across every skill under them; rendering
// that prefix per skill bills it once per skill. The roots table pays it once per
// distinct root and each location becomes a short alias/relative path. A one-line
// rule tells the model to expand aliases by joining them back to the root.
// `fileReadTool` lets a bash-only tool set still load skills: the loading rule names
// the tool the session actually has.
export function formatSkillsForPrompt(
	skills: Skill[],
	fileReadTool: "read" | "bash" = "read",
	limits?: SkillCatalogLimits,
): string {
	return buildSkillCatalog(skills, fileReadTool, resolveSkillCatalogLimits(limits)).prompt;
}

function renderSkills(
	visibleSkills: readonly Skill[],
	options: {
		readonly fileReadTool: "read" | "bash";
		readonly compact: boolean;
		readonly namesOnly: boolean;
		readonly omitted: number;
		readonly descriptionChars: number;
	},
): string {
	if (visibleSkills.length === 0 && options.omitted === 0) {
		return "";
	}

	const rootByPath = new Map<string, string>();
	for (const skill of visibleSkills) {
		const { root } = skillLocation(skill.filePath);
		if (!rootByPath.has(root)) rootByPath.set(root, `r${rootByPath.size}`);
	}

	const lines = [
		"\n\nThe following skills provide specialized instructions for specific tasks.",
		options.fileReadTool === "read"
			? "Use the read tool to load a skill's file when its description matches the task and its instructions would change the work; keyword overlap or mere availability is not a reason."
			: "Use bash to load a skill's file when its description matches the task and its instructions would change the work; keyword overlap or mere availability is not a reason.",
		"When a skill file references a relative path, resolve it against the skill directory (parent of SKILL.md / dirname of the path) and use that absolute path in tool commands.",
		"",
		"<skill_roots>",
	];
	for (const [dir, alias] of rootByPath) {
		// pinnedDisplayPath: the test-only checkout pin (senpi#5067); the path itself unless SENPI_TEST_WORKSTATION pins it.
		lines.push(`  <${alias}>${escapeXml(pinnedDisplayPath(dir))}</${alias}>`);
	}
	const oneLine = options.compact || options.namesOnly;
	lines.push(
		"</skill_roots>",
		oneLine
			? `Each line is \`- name [location]${options.namesOnly ? "" : ": when to use it"}\`. A location \`rN\` means the file \`rN/<name>/SKILL.md\`; a longer location is the file's path under that root.`
			: "A location's `rN/` prefix expands to the matching root above.",
		"",
		"<available_skills>",
	);

	for (const skill of visibleSkills) {
		if (oneLine) {
			lines.push(compactSkillLine(skill, rootByPath, options.namesOnly ? undefined : options.descriptionChars));
			continue;
		}
		const location = skillLocation(skill.filePath);
		const alias = rootByPath.get(location.root);
		lines.push("  <skill>");
		lines.push(`    <name>${escapeXml(skill.name)}</name>`);
		if (!options.namesOnly) {
			lines.push(`    <description>${escapeXml(skill.description)}</description>`);
		}
		lines.push(`    <location>${escapeXml(`${alias}/${location.relative}`)}</location>`);
		lines.push("  </skill>");
	}

	if (options.omitted > 0) lines.push(`  <omitted_skills>${options.omitted}</omitted_skills>`);
	lines.push("</available_skills>");

	return lines.join("\n");
}

/**
 * A skill file's catalog root (the parent of `<name>/SKILL.md`) and its location under that root, with `/` separators
 * whatever the platform's: `skill://` aliases and the root-relative paths the model expands join with `/` (#6107).
 */
function skillLocation(filePath: string): { readonly root: string; readonly relative: string } {
	// A drive or UNC path may also come from an SDK caller on POSIX. In native POSIX paths a backslash is data.
	const windows = sep === "\\" || /^(?:[a-z]:[\\/]|\\\\)/i.test(filePath);
	const paths = windows ? win32 : posix;
	const root = paths.dirname(paths.dirname(filePath));
	const relative = paths.relative(root, filePath);
	return windows ? { root: root.replaceAll("\\", "/"), relative: relative.replaceAll("\\", "/") } : { root, relative };
}

// A large catalog rides on every request, so each skill is one line: its name, the shortest location that still
// resolves (the root alias alone when the file is `<root>/<name>/SKILL.md`), and a one-line description.
function compactSkillLine(
	skill: Skill,
	rootByPath: ReadonlyMap<string, string>,
	descriptionChars: number | undefined,
): string {
	const { root, relative: path } = skillLocation(skill.filePath);
	const alias = rootByPath.get(root);
	const location = path === `${skill.name}/SKILL.md` ? alias : `${alias}/${path}`;
	const head = `- ${escapeXml(skill.name)} [${escapeXml(location ?? path)}]`;
	return descriptionChars === undefined
		? head
		: `${head}: ${escapeXml(oneLineDescription(skill.description, descriptionChars))}`;
}

function escapeXml(str: string): string {
	return str
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&apos;");
}
