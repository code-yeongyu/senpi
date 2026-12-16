import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { filesystemAnswer, openAnswered } from "@code-yeongyu/senpi-machine-ops";
import { splitBom } from "../../utils/text.ts";
import {
	applyEditsToNormalizedContent,
	type Edit,
	type EditDiffError,
	type EditDiffResult,
	generateDiffString,
	normalizeToLF,
} from "./edit-diff.ts";
import { resolveToCwd } from "./path-utils.ts";

/**
 * Compute the diff for one or more edit operations without applying them.
 * Used for preview rendering in the TUI before the tool executes.
 */
export async function computeEditsDiff(
	path: string,
	edits: Edit[],
	cwd: string,
): Promise<EditDiffResult | EditDiffError> {
	const absolutePath = resolveToCwd(path, cwd);

	try {
		// Check if file exists and is readable
		try {
			await filesystemAnswer(access(absolutePath, constants.R_OK), absolutePath);
		} catch (error: unknown) {
			const errorMessage = error instanceof Error && "code" in error ? `Error code: ${error.code}` : String(error);
			return { error: `Could not edit file: ${path}. ${errorMessage}.` };
		}

		// Read the file
		const handle = await openAnswered(absolutePath, "r");
		let rawContent: string;
		try {
			rawContent = await handle.readFile("utf-8");
		} finally {
			await handle.close();
		}

		// Strip BOM before matching (LLM won't include invisible BOM in oldText)
		const { text: content } = splitBom(rawContent);
		const normalizedContent = normalizeToLF(content);
		const { baseContent, newContent } = applyEditsToNormalizedContent(normalizedContent, edits, path);

		// Generate the diff
		return generateDiffString(baseContent, newContent);
	} catch (err) {
		return { error: err instanceof Error ? err.message : String(err) };
	}
}
