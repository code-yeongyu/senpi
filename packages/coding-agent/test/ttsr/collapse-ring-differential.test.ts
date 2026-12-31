import { describe, expect, it } from "vitest";

import { collapseDetector, createCollapseState } from "../../src/core/extensions/builtin/ttsr/detectors/collapse.ts";
import {
	createLineCycleState,
	type LineCycleState,
	LONG_LINE_CYCLES,
	TIGHT_LINE_CYCLES,
	updateLineCycles,
} from "../../src/core/extensions/builtin/ttsr/detectors/collapse-lines.ts";
import {
	createNearDuplicateState,
	type NearDuplicateState,
	updateNearDuplicates,
} from "../../src/core/extensions/builtin/ttsr/detectors/collapse-near-duplicates.ts";
import {
	createParagraphRepeatState,
	type ParagraphRepeatState,
	updateParagraphRepeats,
} from "../../src/core/extensions/builtin/ttsr/detectors/collapse-paragraphs.ts";
import {
	createShortPeriodState,
	type ShortPeriodState,
	updateShortPeriods,
} from "../../src/core/extensions/builtin/ttsr/detectors/collapse-periods.ts";
import {
	createDominantRunState,
	createWhitespaceFloodState,
	type DominantRunState,
	isAsciiAlphanumeric,
	isDecorativeScalar,
	updateDominantRun,
	updateWhitespaceFlood,
	type WhitespaceFloodState,
} from "../../src/core/extensions/builtin/ttsr/detectors/collapse-scalars.ts";
import {
	FixedRing,
	isAsciiWhitespace,
	type ScalarEntry,
	ScalarRing,
	ScalarScanner,
} from "../../src/core/extensions/builtin/ttsr/stream-utils.ts";
import type { DetectorContext, DetectorMatch } from "../../src/core/extensions/builtin/ttsr/types.ts";
import { buildCjkArticle, buildHealthyPrefix, healthyWord, lcg } from "./collapse-test-inputs.ts";

// Reference: FixedRing, the short-period detector and the collapse delta loop as they were before the ring became a
// preallocated buffer and the period loop began comparing code points, copied unchanged apart from names. Every check
// below compares the shipped code with this copy.

class ReferenceRing<T> {
	readonly #capacity: number;
	#entries: T[] = [];

	constructor(capacity: number) {
		this.#capacity = capacity;
	}

	push(entry: T): void {
		this.#entries.push(entry);
		if (this.#entries.length > this.#capacity) {
			this.#entries.shift();
		}
	}

	getBack(offset: number): T | undefined {
		return this.#entries[this.#entries.length - 1 - offset];
	}

	get size(): number {
		return this.#entries.length;
	}

	toArray(): T[] {
		return [...this.#entries];
	}

	clear(): void {
		this.#entries = [];
	}
}

const REFERENCE_TAIL_RING_CAPACITY = 512;
const PERIOD_MIN = 2;
const PERIOD_MAX = 64;
const PERIOD_SPAN_MIN = 256;
const PERIOD_REPS_MIN = 8;

const BASE64_EXTRA_CODES: ReadonlySet<number> = new Set([43, 47, 61]);
const TABULAR_SEPARATOR_CODES: ReadonlySet<number> = new Set([46, 44, 58, 59, 45, 47, 124]);
const CODE_PUNCT_CODES: ReadonlySet<number> = new Set(
	"{}()[]<>,;.:=+-*/&|^%$#@~`'\"\\_".split("").map((ch) => ch.charCodeAt(0)),
);

function everyCodeUnit(text: string, predicate: (code: number) => boolean): boolean {
	for (let i = 0; i < text.length; i++) {
		if (!predicate(text.charCodeAt(i))) return false;
	}
	return true;
}

function isDigitOrHexLetter(code: number): boolean {
	return (code >= 48 && code <= 57) || (code >= 65 && code <= 70) || (code >= 97 && code <= 102);
}

function isWhitespaceOnlyUnit(unit: string): boolean {
	return everyCodeUnit(unit, isAsciiWhitespace);
}

function isDecorativeUnit(unit: string): boolean {
	return everyCodeUnit(unit, (code) => isAsciiWhitespace(code) || isDecorativeScalar(code));
}

function isBase64CompatibleUnit(unit: string): boolean {
	return everyCodeUnit(unit, (code) => isAsciiAlphanumeric(code) || BASE64_EXTRA_CODES.has(code));
}

function isNumericTabularUnit(unit: string): boolean {
	return everyCodeUnit(
		unit,
		(code) => isAsciiWhitespace(code) || TABULAR_SEPARATOR_CODES.has(code) || isDigitOrHexLetter(code),
	);
}

function isCodeLikeUnit(unit: string): boolean {
	return everyCodeUnit(unit, (code) => isAsciiWhitespace(code) || CODE_PUNCT_CODES.has(code));
}

function decodeJsonEscapedUnit(unit: string): string | undefined {
	if (!unit.includes("\\")) return undefined;
	for (let shift = 0; shift < unit.length; shift++) {
		try {
			return JSON.parse(`"${unit.slice(shift)}${unit.slice(0, shift)}"`) as string;
		} catch {
			continue;
		}
	}
	return undefined;
}

function isEligibleUnit(unit: string): boolean {
	const decoded = decodeJsonEscapedUnit(unit);
	if (decoded !== undefined && !isWhitespaceOnlyUnit(decoded) && isDecorativeUnit(decoded)) return false;
	return (
		!isWhitespaceOnlyUnit(unit) &&
		!isDecorativeUnit(unit) &&
		!isBase64CompatibleUnit(unit) &&
		!isNumericTabularUnit(unit) &&
		!isCodeLikeUnit(unit)
	);
}

function referenceReadUnit(ring: ReferenceRing<ScalarEntry>, period: number): { text: string; width: number } {
	let text = "";
	let width = 0;
	for (let back = period - 1; back >= 0; back--) {
		const scalar = ring.getBack(back);
		if (scalar === undefined) break;
		text += scalar.value;
		width += scalar.width;
	}
	return { text, width };
}

function referenceUpdateShortPeriods(
	state: ShortPeriodState,
	entry: ScalarEntry,
	ring: ReferenceRing<ScalarEntry>,
): DetectorMatch | null {
	for (let period = PERIOD_MIN; period <= PERIOD_MAX; period++) {
		const back = ring.getBack(period);
		if (back === undefined || back.value !== entry.value) {
			state.matched[period] = 0;
			state.unitChecked[period] = false;
			continue;
		}
		if (state.matched[period] === 0) state.blockStart[period] = back.startOffset;
		state.matched[period] += 1;
		if (state.unitChecked[period]) continue;
		if (state.matched[period] < PERIOD_SPAN_MIN || state.matched[period] < PERIOD_REPS_MIN * period) continue;
		state.unitChecked[period] = true;
		const unit = referenceReadUnit(ring, period);
		if (!isEligibleUnit(unit.text)) continue;
		const matched = state.matched[period];
		return {
			rule: "collapse-repetition",
			reason: `short-period recurrence with period ${period} spanning ${matched} scalars`,
			anomalyStartOffset: state.blockStart[period],
			garbageStartOffset: state.blockStart[period] + unit.width,
			detail: { mechanism: "short-period", period, span: matched, repetitions: Math.floor(matched / period) + 1 },
		};
	}
	return null;
}

// The line, paragraph and near-duplicate detectors did not change and reach FixedRing only through push, getBack,
// size and clear, which the ring comparison below checks directly, so both pipelines share them.
interface ReferenceCollapseState {
	readonly scanner: ScalarScanner;
	readonly tailRing: ReferenceRing<ScalarEntry>;
	readonly run: DominantRunState;
	readonly whitespace: WhitespaceFloodState;
	readonly periods: ShortPeriodState;
	readonly lines: LineCycleState;
	readonly longLines: LineCycleState;
	readonly paragraphs: ParagraphRepeatState;
	readonly nearDuplicates: NearDuplicateState;
	latched: DetectorMatch | null;
	latchedAt: number;
}

function createReferenceCollapseState(): ReferenceCollapseState {
	return {
		scanner: new ScalarScanner(),
		tailRing: new ReferenceRing<ScalarEntry>(REFERENCE_TAIL_RING_CAPACITY),
		run: createDominantRunState(),
		whitespace: createWhitespaceFloodState(),
		periods: createShortPeriodState(),
		lines: createLineCycleState(TIGHT_LINE_CYCLES),
		longLines: createLineCycleState(LONG_LINE_CYCLES),
		paragraphs: createParagraphRepeatState(),
		nearDuplicates: createNearDuplicateState(),
		latched: null,
		latchedAt: 0,
	};
}

function referenceCheckDelta(
	state: ReferenceCollapseState,
	delta: string,
	context: DetectorContext,
): DetectorMatch | null {
	if (state.latched !== null) return state.latched;
	const watchParagraphs = context.source !== "tool";
	for (const entry of state.scanner.push(delta)) {
		state.tailRing.push(entry);
		const match =
			updateDominantRun(state.run, entry) ??
			updateWhitespaceFlood(state.whitespace, entry) ??
			referenceUpdateShortPeriods(state.periods, entry, state.tailRing) ??
			updateLineCycles(state.lines, entry) ??
			(watchParagraphs ? updateLineCycles(state.longLines, entry) : null) ??
			(watchParagraphs ? updateParagraphRepeats(state.paragraphs, entry) : null) ??
			(watchParagraphs ? updateNearDuplicates(state.nearDuplicates, entry) : null);
		if (match !== null) {
			state.latched = match;
			state.latchedAt = entry.startOffset + entry.width;
			return match;
		}
	}
	return null;
}

function ringDivergence(capacity: number, seed: number): string | null {
	const next = lcg(seed);
	const reference = new ReferenceRing<number | undefined>(capacity);
	const ring = new FixedRing<number | undefined>(capacity);
	const offsets = [Number.NaN, Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY, -0.5, 0.5, capacity - 0.5];
	for (let offset = -2; offset <= capacity + 2; offset++) offsets.push(offset);
	for (let step = 0; step < 3 * capacity + 64; step++) {
		const roll = (next() >>> 16) % 512;
		if (roll === 0 || step === capacity + 1) {
			reference.clear();
			ring.clear();
		} else {
			const value = roll === 1 ? undefined : step;
			reference.push(value);
			ring.push(value);
		}
		if (ring.size !== reference.size) return `step ${step}: size ${ring.size} instead of ${reference.size}`;
		for (const offset of offsets) {
			const expected = reference.getBack(offset);
			if (!Object.is(ring.getBack(offset), expected)) {
				return `step ${step}: getBack(${offset}) is ${ring.getBack(offset)} instead of ${expected}`;
			}
		}
		const actual = ring.toArray();
		const expected = reference.toArray();
		if (actual.length !== expected.length || actual.some((value, index) => !Object.is(value, expected[index]))) {
			return `step ${step}: toArray is [${actual.join()}] instead of [${expected.join()}]`;
		}
	}
	return null;
}

function expectedCode(entry: ScalarEntry | undefined): number {
	return entry === undefined ? -1 : (entry.value.codePointAt(0) ?? -1);
}

function ringContentDivergence(
	ring: ScalarRing,
	reference: ReferenceRing<ScalarEntry>,
	maxBack: number,
): string | null {
	if (ring.size !== reference.size) return `size ${ring.size} instead of ${reference.size}`;
	for (let back = -1; back <= maxBack; back++) {
		const entry = reference.getBack(back);
		if (ring.getBack(back) !== entry) return `getBack(${back}) holds a different scalar`;
		if (ring.codeBack(back) !== expectedCode(entry)) {
			return `codeBack(${back}) is ${ring.codeBack(back)} instead of ${expectedCode(entry)}`;
		}
	}
	return null;
}

function periodStateDivergence(actual: ShortPeriodState, expected: ShortPeriodState): string | null {
	for (let period = 0; period <= PERIOD_MAX; period++) {
		if (
			actual.matched[period] !== expected.matched[period] ||
			actual.blockStart[period] !== expected.blockStart[period] ||
			actual.unitChecked[period] !== expected.unitChecked[period]
		) {
			return (
				`period ${period} holds matched=${actual.matched[period]} blockStart=${actual.blockStart[period]} ` +
				`unitChecked=${actual.unitChecked[period]}, the reference matched=${expected.matched[period]} ` +
				`blockStart=${expected.blockStart[period]} unitChecked=${expected.unitChecked[period]}`
			);
		}
	}
	return null;
}

function periodDivergence(chunks: readonly string[]): string | null {
	const scanner = new ScalarScanner();
	const referenceRing = new ReferenceRing<ScalarEntry>(REFERENCE_TAIL_RING_CAPACITY);
	const referenceState = createShortPeriodState();
	const ring = createCollapseState().tailRing;
	const state = createShortPeriodState();
	let scalar = 0;
	for (const chunk of chunks) {
		for (const entry of scanner.push(chunk)) {
			referenceRing.push(entry);
			ring.push(entry);
			const expected = JSON.stringify(referenceUpdateShortPeriods(referenceState, entry, referenceRing));
			const actual = JSON.stringify(updateShortPeriods(state, ring));
			if (actual !== expected) return `scalar ${scalar}: ${actual} instead of ${expected}`;
			const divergence =
				periodStateDivergence(state, referenceState) ?? ringContentDivergence(ring, referenceRing, PERIOD_MAX + 1);
			if (divergence !== null) return `scalar ${scalar}: ${divergence}`;
			scalar += 1;
		}
	}
	return null;
}

function pipelineDivergence(chunks: readonly string[], context: DetectorContext): string | null {
	const reference = createReferenceCollapseState();
	const state = createCollapseState();
	for (const [delta, chunk] of chunks.entries()) {
		const expected = JSON.stringify(referenceCheckDelta(reference, chunk, context));
		const actual = JSON.stringify(collapseDetector.checkDelta(state, chunk, context));
		if (actual !== expected) return `delta ${delta}: ${actual} instead of ${expected}`;
		if (
			state.latchedAt !== reference.latchedAt ||
			JSON.stringify(state.latched) !== JSON.stringify(reference.latched)
		) {
			return `delta ${delta}: latched at ${state.latchedAt} instead of ${reference.latchedAt}`;
		}
		const divergence = periodStateDivergence(state.periods, reference.periods);
		if (divergence !== null) return `delta ${delta}: ${divergence}`;
	}
	return null;
}

const SCALAR_RANGES: readonly (readonly [number, number])[] = [
	[0x61, 0x7a],
	[0x20, 0x20],
	[0x0a, 0x0a],
	[0x21, 0x2f],
	[0x30, 0x39],
	[0xc0, 0xff],
	[0x300, 0x36f],
	[0x4e00, 0x4e3f],
	[0xac00, 0xac1f],
	[0x2500, 0x257f],
	[0x200d, 0x200d],
	[0xfe0f, 0xfe0f],
	[0x1f600, 0x1f64f],
	[0x1d400, 0x1d47f],
	[0xd800, 0xdfff],
];

function randomText(seed: number, scalars: number): string {
	const next = lcg(seed);
	let text = "";
	for (let scalar = 0; scalar < scalars; scalar++) {
		const [low, high] = SCALAR_RANGES[(next() >>> 16) % SCALAR_RANGES.length] ?? [0x61, 0x7a];
		text += String.fromCodePoint(low + ((next() >>> 16) % (high - low + 1)));
	}
	return text;
}

function textFrom(alphabet: readonly string[], seed: number, scalars: number): string {
	const next = lcg(seed);
	let text = "";
	for (let scalar = 0; scalar < scalars; scalar++) text += alphabet[(next() >>> 16) % alphabet.length] ?? "a";
	return text;
}

const PROSE_PREFIX = buildHealthyPrefix(400);

const UNIT_ALPHABETS: readonly (readonly [string, readonly string[]])[] = [
	["prose", [..."etaoin shrdlu"]],
	["mixed scripts", ["a", "\u00e9", "\u754c", "\u{1F600}", "\u{1F601}", "\u{1D49C}", " ", "\u0301", "\u200D", "\n"]],
	["decorative", [..."-=*~#_|"]],
];

function periodicStream(period: number, alphabet: readonly string[], seed: number): string {
	const unit = textFrom(alphabet, seed, period);
	const repeats = Math.ceil(Math.max(600, 9 * period + 64) / period);
	return `${PROSE_PREFIX.slice(0, (period * 37) % PROSE_PREFIX.length)}${unit.repeat(repeats)}${randomText(seed, 40)}`;
}

function escapeNonAscii(text: string): string {
	return text.replace(/[^\x00-\x7f]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

function markdownAnswer(): string {
	const table = Array.from(
		{ length: 20 },
		(_, row) => `| ${healthyWord(row)} | ${row * 17} | ${healthyWord(row * 5 + 3)} |`,
	);
	const code = Array.from({ length: 16 }, (_, line) => `\tconst ${healthyWord(line)}${line} = compute(${line});`);
	const list = Array.from({ length: 24 }, (_, item) => `- Step ${item + 1}: set the ${healthyWord(item * 7)} first.`);
	const parts = [buildHealthyPrefix(1200), "", "| word | value | partner |", "|---|---|---|", ...table];
	return [...parts, "", "```ts", ...code, "```", "", ...list, "", buildHealthyPrefix(900)].join("\n");
}

function randomChunks(input: string, seed: number): string[] {
	const next = lcg(seed);
	const chunks: string[] = [];
	let cursor = 0;
	while (cursor < input.length) {
		const size = 1 + ((next() >>> 16) % 97);
		chunks.push(input.slice(cursor, cursor + size));
		cursor += size;
	}
	return chunks;
}

function chunkings(input: string, seed: number): readonly (readonly string[])[] {
	return [[input], input.split(""), randomChunks(input, seed)];
}

const ZWJ_FAMILY = "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}\u200D\u{1F466}";
const RAINBOW_FLAG = "\u{1F3F3}\uFE0F\u200D\u{1F308}";

const STREAMS: readonly (readonly [string, string])[] = [
	["random text", randomText(11, 3000)],
	["random text over a small alphabet", textFrom(["a", "b", " ", "\u{1F600}", "\u{1F601}", "\u754c"], 12, 3000)],
	["prose longer than the ring", buildHealthyPrefix(8000)],
	["markdown answer with a table, code and a list", markdownAnswer()],
	["CJK article", buildCjkArticle(5000, 9)],
	["CJK loop after an article", `${buildCjkArticle(600, 3)}${"\u6c38\u8fdc".repeat(300)}`],
	["emoji ZWJ family loop", ZWJ_FAMILY.repeat(80)],
	["emoji ZWJ flags between spaces", `${RAINBOW_FLAG} `.repeat(150)],
	["combining acute loop", "e\u0301".repeat(300)],
	["stacked combining marks", "a\u0308\u0323 ".repeat(160)],
	["astral letters", "\u{1D49C}\u{1D49D}".repeat(200)],
	["astral emoji sharing one high surrogate", "\u{1F600}\u{1F601}".repeat(200)],
	["astral ideograph beside ASCII", "\u{20000}a".repeat(200)],
	["lone high surrogate beside its pair", "\uD83Dx\u{1F600}".repeat(150)],
	["JSON-escaped box drawing", `// ${"\\u2500".repeat(120)}\n`],
	[
		"JSON-escaped Cyrillic loop",
		escapeNonAscii(JSON.stringify({ text: "\u043f\u0440\u0438\u0432\u0435\u0442 ".repeat(60) })),
	],
];

const SPLIT_STREAMS: readonly (readonly [string, string])[] = [
	["an emoji ZWJ family loop", ZWJ_FAMILY.repeat(60)],
	["a combining acute loop", "e\u0301".repeat(290)],
	["an astral emoji loop", "\u{1F600}\u{1F601}".repeat(150)],
	["a word loop after prose", `${PROSE_PREFIX.slice(0, 200)}${"yes no ".repeat(70)}`],
	["random text", randomText(13, 400)],
];

const TEXT_CONTEXT: DetectorContext = { source: "text", streamKey: "differential", generation: 1 };
const TOOL_CONTEXT: DetectorContext = { source: "tool", streamKey: "tool:0", generation: 1 };

describe("FixedRing against the shift-based ring it replaced", () => {
	it.each([0, 1, 2, 3, 12, 16, 32, 64, 512])("capacity %i", (capacity) => {
		expect(ringDivergence(capacity, 100 + capacity)).toBeNull();
	});

	it("ScalarRing keeps every code point beside its scalar across wraps and clears", () => {
		const ring = new ScalarRing(5);
		const reference = new ReferenceRing<ScalarEntry>(5);
		const failures: string[] = [];
		for (const [index, entry] of new ScalarScanner().push(randomText(17, 600)).entries()) {
			if (index % 37 === 36) {
				ring.clear();
				reference.clear();
			}
			ring.push(entry);
			reference.push(entry);
			const divergence = ringContentDivergence(ring, reference, 6);
			if (divergence !== null) failures.push(`scalar ${index}: ${divergence}`);
		}
		expect(failures).toEqual([]);
	});
});

describe("short-period detector against the string-comparing reference, scalar by scalar", () => {
	it.each(STREAMS)("%s", (_name, input) => {
		const failures = chunkings(input, input.length).flatMap((chunks) => periodDivergence(chunks) ?? []);
		expect(failures).toEqual([]);
	});

	it("repeats units of every period from 1 to 64", () => {
		const failures: string[] = [];
		for (let period = 1; period <= PERIOD_MAX; period++) {
			for (const [name, alphabet] of UNIT_ALPHABETS) {
				for (const chunks of chunkings(periodicStream(period, alphabet, period * 31 + name.length), period)) {
					const divergence = periodDivergence(chunks);
					if (divergence !== null) failures.push(`period ${period} (${name}): ${divergence}`);
				}
			}
		}
		expect(failures).toEqual([]);
	});
});

describe("collapse detector against the reference pipeline, delta by delta", () => {
	it.each(STREAMS)("%s", (_name, input) => {
		const failures: string[] = [];
		for (const context of [TEXT_CONTEXT, TOOL_CONTEXT]) {
			for (const chunks of chunkings(input, input.length)) {
				const divergence = pipelineDivergence(chunks, context);
				if (divergence !== null) failures.push(`${context.source}, ${chunks.length} deltas: ${divergence}`);
			}
		}
		expect(failures).toEqual([]);
	});

	it("repeats units of every period from 1 to 64", () => {
		const failures: string[] = [];
		for (let period = 1; period <= PERIOD_MAX; period++) {
			for (const [name, alphabet] of UNIT_ALPHABETS) {
				const input = periodicStream(period, alphabet, period * 31 + name.length);
				for (const context of [TEXT_CONTEXT, TOOL_CONTEXT]) {
					for (const chunks of chunkings(input, period)) {
						const divergence = pipelineDivergence(chunks, context);
						if (divergence !== null)
							failures.push(`period ${period} (${name}, ${context.source}): ${divergence}`);
					}
				}
			}
		}
		expect(failures).toEqual([]);
	});

	it.each(SPLIT_STREAMS)("splits %s into two deltas at every boundary", (_name, input) => {
		const failures: string[] = [];
		for (let split = 0; split <= input.length; split++) {
			const divergence = pipelineDivergence([input.slice(0, split), input.slice(split)], TEXT_CONTEXT);
			if (divergence !== null) failures.push(`split ${split}: ${divergence}`);
		}
		expect(failures).toEqual([]);
	});
});
