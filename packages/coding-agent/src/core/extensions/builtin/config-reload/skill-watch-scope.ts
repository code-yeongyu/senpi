import { statSync } from "node:fs";
import { join, sep } from "node:path";
import { IGNORE_FILE_NAMES, shouldSkipSkillWalkDirectoryName } from "../../../skill-discovery.ts";

function segmentsOf(relativePath: string): string[] {
	return relativePath.split(sep).filter((segment) => segment !== "");
}

function holdsSkill(directory: string): boolean {
	try {
		return statSync(join(directory, "SKILL.md")).isFile();
	} catch {
		return false;
	}
}

/**
 * Directories `collectSkillEntries` in `../../../skill-discovery.ts` reads: it stops at a directory that holds a
 * SKILL.md. What lies below is the skill's own material or runtime state, and watching it turned a skill's log line
 * into a reload of every open session (senpi#9835).
 */
export function isScannableSkillDirectory(skillsDir: string, relativePath: string): boolean {
	let directory = skillsDir;
	for (const segment of segmentsOf(relativePath)) {
		if (shouldSkipSkillWalkDirectoryName(segment) || holdsSkill(directory)) return false;
		directory = join(directory, segment);
	}
	return true;
}

/** Files that decide which skills exist and what they are: SKILL.md, a Markdown skill at the root, and ignore files. */
export function isSkillSource(skillsDir: string, relativePath: string): boolean {
	const segments = segmentsOf(relativePath);
	const name = segments.pop();
	if (name === undefined || !isScannableSkillDirectory(skillsDir, segments.join(sep))) return false;
	if (name === "SKILL.md" || IGNORE_FILE_NAMES.includes(name.toLowerCase())) return true;
	return segments.length === 0 && name.endsWith(".md") && !name.startsWith(".") && !holdsSkill(skillsDir);
}
