import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { ServerResponse } from "node:http";
import { BenchError } from "../errors.ts";
import { property } from "../json.ts";
import type { Measurement, PathDefinition, Sample } from "../path.ts";
import { compose } from "../steps.ts";
import type { Screen } from "../terminal.ts";

const CHUNKS = 2_000;
const CHUNK_DELAY_MS = 2;

const word = (index: number): string => `w${String(index).padStart(4, "0")}`;

/** Every chunk has this many characters before its word, so the server's equal pieces end exactly at the words. */
const LEAD_LENGTH = 15;
const SYLLABLES = [
	"ka",
	"lo",
	"mi",
	"ne",
	"ru",
	"so",
	"ta",
	"ve",
	"zi",
	"du",
	"fa",
	"go",
	"hi",
	"jo",
	"pe",
	"ba",
] as const;

/** A made-up word that differs from chunk to chunk: omo cuts off an answer that keeps repeating itself. */
function madeUp(seed: number, length: number): string {
	let state = Math.imul(seed + 1, 0x9e3779b1) >>> 0;
	let text = "";
	while (text.length < length) {
		text += SYLLABLES[state >>> 28];
		state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
	}
	return text.slice(0, length);
}

/** `open`, a made-up word, `close`: LEAD_LENGTH characters together. */
const lead =
	(open: string, close = "") =>
	(index: number): string =>
		`${open}${madeUp(index, LEAD_LENGTH - open.length - close.length)}${close}`;

const codeRest = lead(", ", " +");
const itemRest = lead(" and ");

/** An 8-line code block, a paragraph and a 4-item list. The answer goes through them until it has CHUNKS chunks. */
const SECTION = [
	lead("\n\n```ts\n", "("),
	codeRest,
	...Array.from({ length: 7 }, () => [lead(");\n", "("), codeRest]).flat(),
	lead(");\n```\n\n"),
	...Array.from({ length: 15 }, (_, index) => lead(index % 2 === 0 ? " the " : " ")),
	...Array.from({ length: 4 }, () => [lead("\n- "), itemRest]).flat(),
];

const ANSWER = Array.from(
	{ length: CHUNKS },
	(_, index) => `${SECTION[index % SECTION.length]?.(index)} ${word(index)}`,
).join("");

/** Dates each chunk of the answer at the moment the fake server writes it. */
class ChunkWrites implements Disposable {
	readonly at: number[] = [];

	constructor() {
		subscribe("http.server.request.start", this.#watch);
	}

	[Symbol.dispose](): void {
		unsubscribe("http.server.request.start", this.#watch);
	}

	readonly #watch = (event: unknown): void => {
		const response = property(event, "response");
		if (!(response instanceof ServerResponse)) throw new BenchError("a request started without a response");
		response.write = new Proxy(response.write, {
			apply: (write, self, args) => {
				const index = / w(\d{4})"/.exec(String(args[0]))?.[1];
				if (index !== undefined) this.at[Number(index)] = performance.now();
				return Reflect.apply(write, self, args);
			},
		});
	};
}

/** The number of the newest chunk whose word is on screen, or -1. */
const newestChunk = (screen: Screen): number =>
	Math.max(
		-1,
		...screen.rows().flatMap((row: string) => [...row.matchAll(/\bw(\d{4})\b/g)].map(([, n]) => Number(n))),
	);

async function streamAnswer(sample: Sample): Promise<Measurement> {
	using writes = new ChunkWrites();
	const omo = sample.open();
	await compose(omo, "write a long answer");
	omo.type("\r");
	await omo.request(1);
	const from = omo.mark();
	const shownAt: number[] = [];
	const frameMs: number[] = [];
	while (shownAt.length < CHUNKS) {
		const next = shownAt.length;
		let newest = -1;
		const at = await omo.waitFor(`chunk ${word(next)}`, (screen) => {
			newest = newestChunk(screen);
			return newest >= next;
		});
		if (next > 0) frameMs.push(at - (shownAt[next - 1] ?? at));
		// The answer is painted top to bottom, so a frame with this word also holds or has scrolled past the earlier ones.
		while (shownAt.length <= newest) shownAt.push(at);
	}
	const wallMs = shownAt.map((at, index) => at - (writes.at[index] ?? Number.NaN));
	const early = wallMs.findIndex((ms) => !(ms >= 0));
	if (early !== -1) throw new BenchError(`chunk ${word(early)} was on screen without having been sent`);
	const [firstWrite = 0, lastWrite = 0] = [writes.at.at(0), writes.at.at(-1)];
	const measured = omo.measure(from, wallMs, {
		frameGapMs: frameMs,
		streamMs: [lastWrite - firstWrite],
		// omo paces the text it shows and shows the rest at once when the answer ends, so most chunks may wait for that.
		chunksShownWhileStreaming: [shownAt.filter((at) => at < lastWrite).length],
	});
	const { cpuMs } = measured.metrics;
	if (cpuMs === undefined) return measured;
	return { ...measured, metrics: { ...measured.metrics, totalCpuMs: cpuMs.map((ms) => ms * CHUNKS) } };
}

export const path: PathDefinition = {
	id: "stream",
	rank: 4,
	ranked: "Streaming to screen",
	action:
		"Read an answer as it streams in: fake server writes a chunk until the first frame that shows its last word, or a later one, is read",
	run: (session) =>
		session.sample(
			{ variant: "2000-chunks", turns: [{ text: ANSWER, chunks: CHUNKS, chunkDelayMs: CHUNK_DELAY_MS }] },
			streamAnswer,
		),
};
