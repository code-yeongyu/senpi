/**
 * Claude models that reject sampling parameters (non-default `temperature` or `top_p`, any `top_k`) with a 400:
 * Opus 4.7 and later, Sonnet 5.5 / 5.6 and Haiku 5.5 (senpi#2892, senpi#2928). Matched by id on every route, so the
 * Anthropic catalog rows and the OpenAI-compatible gateway rows (OpenRouter, Venice, OpenGateway) agree.
 */
export function rejectsSamplingParams(modelId: string): boolean {
	const id = modelId.toLowerCase();
	return (
		id.includes("opus-4-7") ||
		id.includes("opus-4.7") ||
		id.includes("opus-4-8") ||
		id.includes("opus-4.8") ||
		id.includes("opus-5") ||
		id.includes("opus.5") ||
		id.includes("sonnet-5-5") ||
		id.includes("sonnet-5.5") ||
		id.includes("sonnet-5-6") ||
		id.includes("sonnet-5.6") ||
		id.includes("haiku-5-5") ||
		id.includes("haiku-5.5")
	);
}
