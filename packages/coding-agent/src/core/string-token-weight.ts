/**
 * Long unbroken base64-ish runs (base64 payloads, data URLs, hex dumps) tokenize
 * near 1 token per character, not the ~4 chars/token of prose. Weight such runs
 * 4x so the shared chars/4 heuristic stays conservative for them; otherwise a
 * 1 MB inline screenshot estimates at ~256K tokens while providers count ~1M.
 */
export const MIN_BASE64_RUN = 512;
const BASE64_RUN_RE = new RegExp(`[A-Za-z0-9+/=_-]{${MIN_BASE64_RUN},}`, "g");
const BASE64_CHAR_WEIGHT = 4;

export interface ResidentStringMetrics {
	readonly length: number;
	readonly weighted: number;
	readonly jsonLength: number;
	readonly jsonWeighted: number;
}

export type StringMetricsResolver = (text: string) => ResidentStringMetrics | undefined;

export function weightedChars(text: string): number {
	if (text.length < MIN_BASE64_RUN) return text.length;
	let chars = text.length;
	BASE64_RUN_RE.lastIndex = 0;
	for (const match of text.matchAll(BASE64_RUN_RE)) {
		chars += match[0].length * (BASE64_CHAR_WEIGHT - 1);
	}
	return chars;
}

export function measureResidentStringMetrics(text: string): ResidentStringMetrics {
	const json = JSON.stringify(text);
	return {
		length: text.length,
		weighted: weightedChars(text),
		jsonLength: json.length,
		jsonWeighted: weightedChars(json),
	};
}
