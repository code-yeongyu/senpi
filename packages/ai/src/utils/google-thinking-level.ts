import { getGeminiMajorVersion, isGoogleGeneration4OrLaterModelId } from "../google-thinking-generation.ts";
import type { ThinkingLevelMap } from "../types.ts";

/**
 * Whether this model uses Gemini's discrete `thinkingLevel` control instead of
 * the token-based `thinkingBudget` control. Supported levels come from the
 * model's `thinkingLevelMap`; this only selects the Google wire format.
 */
export function usesGoogleThinkingLevel(model: { id: string; thinkingLevelMap?: ThinkingLevelMap }): boolean {
	const id = model.id.toLowerCase();
	return (
		// Match Gemini 3 Pro/Flash IDs with or without a minor version, such as
		// gemini-3-flash-preview, gemini-3.1-pro-preview, and gemini-3.8-flash.
		/gemini-3(?:\.\d+)?-(?:pro|flash)/.test(id) ||
		// Generation 4 and later only accept discrete levels; a budget is rejected with HTTP 400 (senpi#3292).
		isGoogleGeneration4OrLaterModelId(id) ||
		// Unversioned releases can advertise native XHIGH. Numbered budget models still map it to tokens (#9025).
		(model.thinkingLevelMap?.xhigh?.toLowerCase() === "xhigh" && getGeminiMajorVersion(id) === undefined) ||
		id === "gemini-flash-latest" ||
		id === "gemini-flash-lite-latest" ||
		// Match both hosted Gemma 4 naming forms: gemma-4-* and gemma4-*.
		/gemma-?4/.test(id)
	);
}
