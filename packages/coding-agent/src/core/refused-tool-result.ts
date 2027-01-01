/** What the model sees instead of a tool result that the provider refused. The transcript keeps the result (senpi#10102). */
export const REFUSED_TOOL_RESULT =
	"The tool ran. Its result was removed because the provider refused it under its usage policy.";

export const UNCERTAIN_TOOL_RESULT =
	"This tool result was removed because the provider refused the request that carried it. It may or may not have run; check before repeating it.";

export function isRefusedToolResultText(text: unknown): boolean {
	return text === REFUSED_TOOL_RESULT || text === UNCERTAIN_TOOL_RESULT;
}
