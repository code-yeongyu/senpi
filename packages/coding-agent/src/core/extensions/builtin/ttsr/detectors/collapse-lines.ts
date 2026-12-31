import { CharCode, FixedRing, isAsciiWhitespace, type ScalarEntry } from "../stream-utils.ts";
import { CodeFence } from "../../../../code-fence.ts";
import type { DetectorMatch } from "../types.ts";
import { isDecorativeScalar } from "./collapse-scalars.ts";

export interface LineCycleLimits {
	readonly maxPeriod: number;
	readonly minCycles: number;
	readonly minChars: number;
	/** Blank lines are no part of a cycle, and code, which repeats blocks on purpose, is not watched. */
	readonly proseOnly: boolean;
}

export const TIGHT_LINE_CYCLES: LineCycleLimits = { maxPeriod: 4, minCycles: 6, minChars: 384, proseOnly: false };
export const LONG_LINE_CYCLES: LineCycleLimits = { maxPeriod: 64, minCycles: 10, minChars: 20_000, proseOnly: true };
const LINE_TEXT_RETENTION_MAX = 512;

const SAMPLE_LENGTH = 80;
const HASH_A_OFFSET = 0x811c9dc5;
const HASH_A_PRIME = 0x01000193;
const HASH_B_OFFSET = 5381;
const HASH_B_MULTIPLIER = 31;

interface LineEntry {
	readonly hashA: number;
	readonly hashB: number;
	readonly utf16Length: number;
	readonly startOffset: number;
	readonly eligible: boolean;
	readonly text: string | undefined;
}

export interface LineCycleState {
	readonly limits: LineCycleLimits;
	readonly ring: FixedRing<LineEntry>;
	readonly fence: CodeFence;
	readonly matched: number[];
	readonly repeatedChars: number[];
	readonly blockStart: number[];
	readonly repeatStart: number[];
	hashA: number;
	hashB: number;
	length: number;
	startOffset: number;
	hasContent: boolean;
	blank: boolean;
	retained: string;
	retaining: boolean;
}

export function createLineCycleState(limits: LineCycleLimits): LineCycleState {
	const perPeriod = () => new Array<number>(limits.maxPeriod + 1).fill(0);
	return {
		limits,
		ring: new FixedRing<LineEntry>(limits.maxPeriod + 1),
		fence: new CodeFence(),
		matched: perPeriod(),
		repeatedChars: perPeriod(),
		blockStart: perPeriod(),
		repeatStart: perPeriod(),
		hashA: HASH_A_OFFSET,
		hashB: HASH_B_OFFSET,
		length: 0,
		startOffset: 0,
		hasContent: false,
		blank: true,
		retained: "",
		retaining: true,
	};
}

function measureBlockChars(ring: FixedRing<LineEntry>, period: number): number {
	let chars = 0;
	for (let back = 0; back <= period; back++) {
		const line = ring.getBack(back);
		if (line === undefined) break;
		chars += line.utf16Length;
	}
	return chars;
}

export function updateLineCycles(state: LineCycleState, entry: ScalarEntry): DetectorMatch | null {
	if (entry.value.charCodeAt(0) === CharCode.LineFeed) {
		return completeLine(state, entry);
	}
	for (let i = 0; i < entry.value.length; i++) {
		const code = entry.value.charCodeAt(i);
		state.hashA = Math.imul(state.hashA ^ code, HASH_A_PRIME);
		state.hashB = (Math.imul(state.hashB, HASH_B_MULTIPLIER) + code) | 0;
	}
	const codePoint = entry.value.codePointAt(0) ?? 0;
	if (!isAsciiWhitespace(codePoint)) state.blank = false;
	if (!state.hasContent && !isAsciiWhitespace(codePoint) && !isDecorativeScalar(codePoint)) state.hasContent = true;
	state.length += entry.width;
	if (state.retaining) {
		state.retained += entry.value;
		if (state.retained.length > LINE_TEXT_RETENTION_MAX) {
			state.retaining = false;
			state.retained = "";
		}
	}
	return null;
}

function completeLine(state: LineCycleState, entry: ScalarEntry): DetectorMatch | null {
	const line: LineEntry = {
		hashA: state.hashA,
		hashB: state.hashB,
		utf16Length: state.length,
		startOffset: state.startOffset,
		eligible: state.hasContent,
		text: state.retaining ? state.retained : undefined,
	};
	const inCode = state.limits.proseOnly && state.fence.covers(state.retained);
	const skipped = inCode || (state.limits.proseOnly && state.blank);
	if (inCode) {
		state.ring.clear();
		state.matched.fill(0);
		state.repeatedChars.fill(0);
	}
	if (!skipped) state.ring.push(line);
	state.hashA = HASH_A_OFFSET;
	state.hashB = HASH_B_OFFSET;
	state.length = 0;
	state.startOffset = entry.startOffset + 1;
	state.hasContent = false;
	state.retained = "";
	state.retaining = true;
	state.blank = true;
	if (skipped) return null;
	for (let period = 1; period <= state.limits.maxPeriod; period++) {
		const back = state.ring.getBack(period);
		if (
			back === undefined ||
			!back.eligible ||
			!line.eligible ||
			back.utf16Length !== line.utf16Length ||
			back.hashA !== line.hashA ||
			back.hashB !== line.hashB
		) {
			state.matched[period] = 0;
			state.repeatedChars[period] = 0;
			continue;
		}
		if (state.matched[period] === 0) {
			state.blockStart[period] = back.startOffset;
			state.repeatStart[period] = line.startOffset;
			state.repeatedChars[period] = measureBlockChars(state.ring, period);
			state.matched[period] = 1;
		} else {
			state.matched[period] += 1;
			state.repeatedChars[period] += line.utf16Length;
		}
		if (
			state.matched[period] < (state.limits.minCycles - 1) * period ||
			state.repeatedChars[period] < state.limits.minChars
		) {
			continue;
		}
		const cycles = Math.floor(state.matched[period] / period) + 1;
		return {
			rule: "collapse-repetition",
			reason: `line cycle with period ${period} over ${cycles} cycles (${state.repeatedChars[period]} repeated chars)`,
			anomalyStartOffset: state.blockStart[period],
			garbageStartOffset: state.repeatStart[period],
			detail: {
				mechanism: "line-cycle",
				period,
				cycles,
				repeatedChars: state.repeatedChars[period],
				sample: (line.text ?? "").slice(0, SAMPLE_LENGTH),
			},
		};
	}
	return null;
}
