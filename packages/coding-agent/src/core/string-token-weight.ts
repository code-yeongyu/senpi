/**
 * Long unbroken base64-ish runs (base64 payloads, data URLs, hex dumps) tokenize
 * near 1 token per character, not the ~4 chars/token of prose. Weight such runs
 * 4x so the shared chars/4 heuristic stays conservative for them; otherwise a
 * 1 MB inline screenshot estimates at ~256K tokens while providers count ~1M.
 */
const MIN_BASE64_RUN = 512;
const BASE64_CHAR_WEIGHT = 4;

export interface ResidentStringMetrics {
	readonly length: number;
	readonly weighted: number;
	readonly jsonLength: number;
	readonly jsonWeighted: number;
}

export type StringMetricsResolver = (text: string) => ResidentStringMetrics | undefined;

function isBase64RunChar(code: number): boolean {
	return (
		(code >= 65 && code <= 90) || // A-Z
		(code >= 97 && code <= 122) || // a-z
		(code >= 48 && code <= 57) || // 0-9
		code === 43 || // +
		code === 47 || // /
		code === 61 || // =
		code === 95 || // _
		code === 45 // -
	);
}

export function weightedChars(text: string): number {
	const len = text.length;
	if (len < MIN_BASE64_RUN) return len;
	let chars = len;
	let run = 0;
	for (let i = 0; i < len; i++) {
		if (isBase64RunChar(text.charCodeAt(i))) {
			run++;
		} else {
			if (run >= MIN_BASE64_RUN) chars += run * (BASE64_CHAR_WEIGHT - 1);
			run = 0;
		}
	}
	if (run >= MIN_BASE64_RUN) chars += run * (BASE64_CHAR_WEIGHT - 1);
	return chars;
}

const BASE64_RUN_ONLY = /^[\w+/=-]*$/;

export function measureResidentStringMetrics(text: string): ResidentStringMetrics {
	if (BASE64_RUN_ONLY.test(text)) {
		// JSON only adds the quotes; a picture is measured without a copy of it.
		const weighted = weightedChars(text);
		return { length: text.length, weighted, jsonLength: text.length + 2, jsonWeighted: weighted + 2 };
	}
	const json = JSON.stringify(text);
	return {
		length: text.length,
		weighted: weightedChars(text),
		jsonLength: json.length,
		jsonWeighted: weightedChars(json),
	};
}
